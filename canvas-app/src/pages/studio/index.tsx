import { useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Drawer, Dropdown, Image, Input, Modal, Popconfirm, Tooltip } from "antd";
import {
    ArrowRight,
    Check,
    ChevronDown,
    Clapperboard,
    Download,
    Film,
    FolderOpen,
    FolderPlus,
    Image as ImageIcon,
    LoaderCircle,
    Mic,
    Package,
    Plus,
    Sparkles,
    Square,
    Trash2,
    Upload,
    User,
    Volume2,
    X,
} from "lucide-react";
import { nanoid } from "nanoid";

import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { StoryboardComposeDialog } from "@/components/canvas/storyboard-compose-dialog";
import {
    StoryboardNodeContent,
    type StoryboardFrameOverrides,
    type StoryboardVideoOverrides,
} from "@/components/canvas/nodes/storyboard-node";
import { CreditSymbol } from "@/constant/credits";
import { getImageModelResolutionOptions } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { SettingsSection, SettingsSegmented, useSettingsPalette } from "@/components/settings-panel-primitives";
import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { buildCharacterSlotPrompt, getSlotDef, getSlotDefs } from "@/lib/canvas/character-card-slots";
import { buildStoryboardVideoPrompt, resolveEffectiveStoryboardVideoMode } from "@/lib/canvas/storyboard-video-mode";
import { thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import { scopedKey } from "@/lib/storage-scope";
import { readSmartToolPrefs, sanitizeResolutionPref, writeSmartToolPrefs } from "@/lib/tools/smart-tools-prefs";
import { findCustomVideoModelSpec } from "@/lib/video/video-model-spec";
import { estimatePoints, estimateTextPoints, fetchPriceRules, type PriceRule } from "@/services/api/credits";
import { parseUserFeatures } from "@/services/api/auth";
import { recordGenerationHistory } from "@/services/api/generation-history";
import { requestEdit, requestGeneration } from "@/services/api/image";
import { requestVideoGeneration, resumeVideoGenerationTask, storeGeneratedVideo } from "@/services/api/video";
import { pruneNodeVideoTaskMap, readNodeVideoHandleMap, rememberNodeVideoTask, videoTaskStorageKey } from "@/services/api/video-task-state";
import { storeServerImage, uploadImage } from "@/services/image-storage";
import { useAssetStore } from "@/stores/use-asset-store";
import { buildApiUrl, effectiveImageResolution, resolveModelRequestConfig, useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { CanvasNodeType, type CanvasCharacterImageSlot, type CanvasCharacterProfile, type CanvasNodeData, type CanvasStoryboardRow } from "@/types/canvas";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio } from "@/types/media";

type StudioStep = "script" | "cast" | "storyboard" | "compose";

type StudioCharacter = {
    id: string;
    profile: CanvasCharacterProfile;
};

type StudioExportedFilm = {
    id: string;
    title: string;
    url: string;
    width?: number;
    height?: number;
    durationMs?: number;
    createdAt: number;
};

type StudioProject = {
    id: string;
    title: string;
    script: string;
    characters: StudioCharacter[];
    rows: CanvasStoryboardRow[];
    exports: StudioExportedFilm[];
    createdAt: number;
    updatedAt: number;
};

type ParsedScriptResult = {
    characters: Array<{
        roleType: CanvasCharacterProfile["roleType"];
        name: string;
        appearance: string;
        voiceNote?: string;
        avoidTags?: string[];
    }>;
    shots: Array<{
        shotSize: string;
        cameraMove: string;
        durationSec: number;
        prompt: string;
        dialogue?: string;
        characterNames?: string[];
    }>;
};

const STORAGE_BASE_KEY = "rasgo_film_studio_projects";

const SCRIPT_STARTERS = [
    {
        label: "海边短剧",
        title: "海边夕阳",
        script: "夕阳余晖下的海滨木栈道，24岁短发女生林夏身穿鼠尾草绿衬衫站在栏杆旁眺望金色海面。26岁男生陆沉穿米白针织开衫走近微笑：“今天天气真好，我们一起去看日落吧。”林夏回头轻笑，两人并肩望向海天交界处。",
    },
    {
        label: "咖啡广告",
        title: "晨光手冲",
        script: "清晨第一缕阳光洒在胡桃木咖啡吧台上，黑色细长手冲壶缓缓将热水注入现磨咖啡粉，细腻油脂翻涌升起热气。切换琥珀色咖啡落入玻璃杯的慢镜头特写。旁白：“唤醒清晨的，不只是一杯咖啡。”",
    },
    {
        label: "雨夜悬疑",
        title: "霓虹雨夜",
        script: "深夜霓虹闪烁的潮湿街巷，雨水顺着黑色风衣帽檐滴落。男侦探陈默停在旧书店门口抬头看向二楼忽明忽暗的暖黄灯光，推开木门，铜风铃清脆作响。",
    },
] as const;

function createDefaultProject(title = "未命名短片"): StudioProject {
    const now = Date.now();
    return {
        id: `studio-${nanoid(8)}`,
        title,
        script: "",
        characters: [],
        rows: [
            { id: `shot-${nanoid(6)}`, shotNumber: "S01", shotSize: "全景", cameraMove: "固定", durationSec: 5, prompt: "", dialogue: "", characterNodeIds: [], frameStatus: "idle" },
            { id: `shot-${nanoid(6)}`, shotNumber: "S02", shotSize: "中景", cameraMove: "推", durationSec: 5, prompt: "", dialogue: "", characterNodeIds: [], frameStatus: "idle" },
            { id: `shot-${nanoid(6)}`, shotNumber: "S03", shotSize: "特写", cameraMove: "固定", durationSec: 5, prompt: "", dialogue: "", characterNodeIds: [], frameStatus: "idle" },
        ],
        exports: [],
        createdAt: now,
        updatedAt: now,
    };
}

function loadStudioProjects(): StudioProject[] {
    try {
        const raw = localStorage.getItem(scopedKey(STORAGE_BASE_KEY));
        if (!raw) return [createDefaultProject("我的第一条短片")];
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed as StudioProject[];
    } catch {
        /* ignore */
    }
    return [createDefaultProject("我的第一条短片")];
}

function parseFullScript(rawText: string): ParsedScriptResult {
    const stripped = rawText
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();
    const validSizes = ["远景", "全景", "中景", "近景", "特写"];
    const validMoves = ["固定", "推", "拉", "摇", "移", "跟", "环绕"];
    const validRoles = ["character", "scene", "prop"];

    const objStart = stripped.indexOf("{");
    const objEnd = stripped.lastIndexOf("}");
    const arrStart = stripped.indexOf("[");
    const arrEnd = stripped.lastIndexOf("]");

    let parsed: Record<string, unknown> | unknown[] | null = null;
    if (objStart >= 0 && objEnd > objStart && (arrStart < 0 || objStart < arrStart)) {
        parsed = JSON.parse(stripped.slice(objStart, objEnd + 1));
    } else if (arrStart >= 0 && arrEnd > arrStart) {
        parsed = JSON.parse(stripped.slice(arrStart, arrEnd + 1));
    }
    if (!parsed) return { characters: [], shots: [] };

    const rawChars = Array.isArray(parsed) ? [] : Array.isArray((parsed as Record<string, unknown>).characters) ? ((parsed as Record<string, unknown>).characters as unknown[]) : [];
    const rawShots = Array.isArray(parsed) ? parsed : Array.isArray((parsed as Record<string, unknown>).shots) ? ((parsed as Record<string, unknown>).shots as unknown[]) : [];

    const characters: ParsedScriptResult["characters"] = [];
    for (const item of rawChars) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const name = typeof rec.name === "string" ? rec.name.trim() : "";
        if (!name) continue;
        const roleType = validRoles.includes(String(rec.roleType)) ? (rec.roleType as CanvasCharacterProfile["roleType"]) : "character";
        const avoidTags = Array.isArray(rec.avoidTags) ? rec.avoidTags.map((x) => String(x || "").trim()).filter(Boolean) : [];
        characters.push({
            roleType,
            name,
            appearance: typeof rec.appearance === "string" ? rec.appearance.trim() : "",
            voiceNote: typeof rec.voiceNote === "string" ? rec.voiceNote.trim() : "",
            avoidTags,
        });
    }

    const shots: ParsedScriptResult["shots"] = [];
    for (const item of rawShots) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const prompt = typeof rec.prompt === "string" ? rec.prompt.trim() : "";
        if (!prompt) continue;
        const rawDur = Number(rec.durationSec);
        const characterNames = Array.isArray(rec.characterNames)
            ? rec.characterNames.map((x) => String(x || "").trim()).filter(Boolean)
            : [];
        shots.push({
            shotSize: validSizes.includes(String(rec.shotSize)) ? String(rec.shotSize) : "中景",
            cameraMove: validMoves.includes(String(rec.cameraMove)) ? String(rec.cameraMove) : "固定",
            durationSec: rawDur >= 13 ? 15 : rawDur >= 8 ? 10 : 5,
            prompt,
            dialogue: typeof rec.dialogue === "string" ? rec.dialogue.trim() : "",
            characterNames,
        });
    }

    return { characters, shots };
}

export default function StudioPage() {
    const { message } = App.useApp();
    const p = useSettingsPalette();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const config = useConfigStore((state) => state.config);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled !== false);
    const currentUser = useUserStore((state) => state.user);
    const currentUserId = currentUser?.id || "";
    const creditsBalance = currentUser?.credits ?? 0;
    const userFeatures = useMemo(
        () => parseUserFeatures(currentUser?.features, currentUser?.serverRole),
        [currentUser?.features, currentUser?.serverRole],
    );

    const [projects, setProjects] = useState<StudioProject[]>(() => loadStudioProjects());
    const [activeProjectId, setActiveProjectId] = useState<string>(() => projects[0]?.id || "");
    const [projectMenuOpen, setProjectMenuOpen] = useState(false);
    const [step, setStep] = useState<StudioStep>("script");

    useEffect(() => {
        if (step === "compose" && !userFeatures.shortFilm) setStep("storyboard");
    }, [step, userFeatures.shortFilm]);

    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [assetPickerTarget, setAssetPickerTarget] = useState<"library" | string>("library");
    const [previewState, setPreviewState] = useState<{ items: Array<{ src: string; alt?: string }>; current: number } | null>(null);
    const [exportsDrawerOpen, setExportsDrawerOpen] = useState(false);
    const [activeExport, setActiveExport] = useState<StudioExportedFilm | null>(null);

    // 剧本解析状态
    const [splitModel, setSplitModel] = useState<string>(() => readSmartToolPrefs("storyboard").chatModel || config.model || "");
    const [parsing, setParsing] = useState(false);
    const [parseElapsedSec, setParseElapsedSec] = useState(1);

    useEffect(() => {
        if (!parsing) {
            setParseElapsedSec(1);
            return;
        }
        const startedAt = Date.now();
        setParseElapsedSec(1);
        const timer = window.setInterval(() => {
            setParseElapsedSec(Math.max(1, Math.floor((Date.now() - startedAt) / 1000) + 1));
        }, 500);
        return () => window.clearInterval(timer);
    }, [parsing]);
    const parseAbortRef = useRef<AbortController | null>(null);

    // 角色编辑弹窗 + 批量定妆状态
    const [editingCharId, setEditingCharId] = useState<string | null>(null);
    const [activeCharSlot, setActiveCharSlot] = useState<CanvasCharacterImageSlot>("hero");
    const [charModel, setCharModel] = useState<string>(() => readSmartToolPrefs("characterCard").model || config.imageModel || config.model || "");
    const [charRes, setCharRes] = useState<string>(() => sanitizeResolutionPref(readSmartToolPrefs("characterCard").resolution) || "auto");
    const [charBusyMap, setCharBusyMap] = useState<Record<string, boolean>>({});
    const [charUploading, setCharUploading] = useState(false);
    const [batchCastBusyIds, setBatchCastBusyIds] = useState<string[]>([]);
    const [tagDraft, setTagDraft] = useState("");
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);
    const charAbortMapRef = useRef<Map<string, AbortController>>(new Map());
    const batchCastAbortRef = useRef<AbortController | null>(null);
    const charFileRef = useRef<HTMLInputElement>(null);
    const charAudioRef = useRef<HTMLInputElement>(null);
    const addAsset = useAssetStore((state) => state.addAsset);

    const projectsRef = useRef(projects);
    projectsRef.current = projects;
    const resumedVideoKeysRef = useRef<Set<string>>(new Set());

    const studioTaskBucket = (projId: string) => `studio:${projId}`;

    const clearStudioVideoTask = (projId: string, rowId: string) => {
        try {
            const bucket = studioTaskBucket(projId);
            const map = readNodeVideoHandleMap(bucket);
            if (!(rowId in map)) return;
            delete map[rowId];
            localStorage.setItem(videoTaskStorageKey(bucket), JSON.stringify(map));
        } catch {
            /* ignore */
        }
    };

    const persistProjectsSync = (next: StudioProject[]) => {
        projectsRef.current = next;
        try {
            localStorage.setItem(scopedKey(STORAGE_BASE_KEY), JSON.stringify(next));
        } catch {
            /* ignore */
        }
    };

    useEffect(() => {
        try {
            localStorage.setItem(scopedKey(STORAGE_BASE_KEY), JSON.stringify(projects));
        } catch {
            /* ignore */
        }
    }, [projects]);

    useEffect(() => {
        if (!creditsEnabled || !currentUserId) return;
        if (priceRules.length > 0) return;
        let cancelled = false;
        void fetchPriceRules()
            .then((rules) => {
                if (!cancelled && rules.length > 0) setPriceRules(rules);
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [creditsEnabled, currentUserId, step, priceRules.length]);

    // 卸载时绝不自动 abort 正在进行的生成任务（上游已扣费，应让结果正常落盘回填）

    const project = useMemo(() => projects.find((pr) => pr.id === activeProjectId) || projects[0], [projects, activeProjectId]);
    const editingChar = editingCharId ? project?.characters.find((c) => c.id === editingCharId) || null : null;

    const patchProject = (id: string, fn: (pr: StudioProject) => StudioProject) => {
        // 同步更新 ref 并直写 localStorage：即使切到 /canvas/:id 导致组件卸载，异步完成的视频/首帧仍能可靠落盘不丢
        const next = projectsRef.current.map((pr) => (pr.id === id ? { ...fn(pr), updatedAt: Date.now() } : pr));
        persistProjectsSync(next);
        setProjects(next);
    };

    // 页面挂载 / F5 刷新后自动续跑仍未完成的视频任务（复用画布同款 video-task-state 句柄），并清理无句柄僵尸 loading
    useEffect(() => {
        const snapshot = projectsRef.current;
        for (const pr of snapshot) {
            const bucket = studioTaskBucket(pr.id);
            const aliveRowIds = new Set(pr.rows.map((r) => r.id));
            pruneNodeVideoTaskMap(bucket, aliveRowIds);
            const handles = readNodeVideoHandleMap(bucket);
            for (const row of pr.rows) {
                if (row.frameStatus === "loading") {
                    patchProject(pr.id, (p0) => ({
                        ...p0,
                        rows: p0.rows.map((r) => (r.id === row.id ? { ...r, frameStatus: r.frameUrl ? "success" : "idle" } : r)),
                    }));
                }
                if (row.videoStatus !== "loading") continue;
                const handle = handles[row.id];
                const resumeKey = `${pr.id}:${row.id}:${handle?.id || ""}`;
                if (!handle) {
                    patchProject(pr.id, (p0) => ({
                        ...p0,
                        rows: p0.rows.map((r) => (r.id === row.id ? { ...r, videoStatus: r.videoUrl ? "success" : "idle" } : r)),
                    }));
                    continue;
                }
                if (resumedVideoKeysRef.current.has(resumeKey)) continue;
                resumedVideoKeysRef.current.add(resumeKey);
                void (async () => {
                    try {
                        const res = await resumeVideoGenerationTask(config, handle);
                        const stored = await storeGeneratedVideo(res);
                        recordGenerationHistory({
                            source: "studio",
                            kind: "video",
                            title: row.shotNumber ? `镜 ${row.shotNumber}` : "成片工坊视频",
                            prompt: row.prompt || "",
                            model: config.videoModel || config.model || "",
                            url: stored.url,
                            storageKey: stored.storageKey,
                            mimeType: stored.mimeType || "video/mp4",
                            width: stored.width || 0,
                            height: stored.height || 0,
                            projectId: pr.id,
                            projectTitle: pr.title,
                            dedupeKey: `studio:${stored.storageKey || stored.url}`,
                        });
                        patchProject(pr.id, (p0) => ({
                            ...p0,
                            rows: p0.rows.map((r) =>
                                r.id === row.id
                                    ? { ...r, videoStatus: "success", videoUrl: stored.url, videoStorageKey: stored.storageKey, videoNodeId: stored.storageKey }
                                    : r,
                            ),
                        }));
                    } catch {
                        patchProject(pr.id, (p0) => ({
                            ...p0,
                            rows: p0.rows.map((r) => (r.id === row.id ? { ...r, videoStatus: r.videoUrl ? "success" : "error" } : r)),
                        }));
                    } finally {
                        clearStudioVideoTask(pr.id, row.id);
                        resumedVideoKeysRef.current.delete(resumeKey);
                    }
                })();
            }
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const createProject = () => {
        const next = createDefaultProject(`新短片 ${projects.length + 1}`);
        setProjects((prev) => [next, ...prev]);
        setActiveProjectId(next.id);
        setStep("script");
    };

    const deleteProject = (id: string) => {
        if (projects.length <= 1) return;
        const rest = projects.filter((pr) => pr.id !== id);
        setProjects(rest);
        if (activeProjectId === id) setActiveProjectId(rest[0].id);
    };

    // ---------- 角色与资产 ----------
    const addBlankCharacter = (roleType: CanvasCharacterProfile["roleType"] = "character") => {
        if (!project) return;
        const label = roleType === "scene" ? "新场景" : roleType === "prop" ? "新道具" : "新角色";
        const newChar: StudioCharacter = {
            id: `char-${nanoid(8)}`,
            profile: { roleType, name: label, appearance: "", voiceNote: "", avoidTags: [], images: [] },
        };
        patchProject(project.id, (pr) => ({ ...pr, characters: [...pr.characters, newChar] }));
        setActiveCharSlot("hero");
        setEditingCharId(newChar.id);
    };

    const updateCharProfile = (charId: string, patch: Partial<CanvasCharacterProfile>) => {
        if (!project) return;
        patchProject(project.id, (pr) => ({
            ...pr,
            characters: pr.characters.map((c) => (c.id === charId ? { ...c, profile: { ...c.profile, ...patch } } : c)),
        }));
    };

    const setCharSlotImage = (charId: string, slot: CanvasCharacterImageSlot, url?: string, storageKey?: string) => {
        const curProj = projectsRef.current.find((pr) => pr.id === project?.id);
        const target = curProj?.characters.find((c) => c.id === charId);
        if (!target || !curProj) return;
        const def = getSlotDef(target.profile.roleType, slot);
        const others = (target.profile.images || []).filter((i) => i.slot !== slot);
        const nextImages = url ? [{ id: `img-${nanoid(6)}`, slot, label: def.label, url, storageKey }, ...others] : others;
        nextImages.sort((a, b) => (a.slot === "hero" ? -1 : b.slot === "hero" ? 1 : 0));
        patchProject(curProj.id, (pr) => ({
            ...pr,
            characters: pr.characters.map((c) => (c.id === charId ? { ...c, profile: { ...c.profile, images: nextImages } } : c)),
        }));
    };

    const removeCharacter = (charId: string) => {
        if (!project) return;
        patchProject(project.id, (pr) => ({
            ...pr,
            characters: pr.characters.filter((c) => c.id !== charId),
            rows: pr.rows.map((r) => ({ ...r, characterNodeIds: (r.characterNodeIds || []).filter((id) => id !== charId) })),
        }));
        if (editingCharId === charId) setEditingCharId(null);
    };

    const handleAssetPicked = (payload: InsertAssetPayload) => {
        setAssetPickerOpen(false);
        if (!project) return;
        if (assetPickerTarget !== "library") {
            if (payload.kind === "image" && payload.dataUrl) {
                setCharSlotImage(assetPickerTarget, activeCharSlot, payload.dataUrl, payload.storageKey);
                message.success("已绑定资产图片");
            } else if (payload.kind === "character" && payload.profile) {
                updateCharProfile(assetPickerTarget, payload.profile);
                message.success("已套用角色资产");
            }
            return;
        }
        if (payload.kind === "character" && payload.profile) {
            patchProject(project.id, (pr) => ({ ...pr, characters: [...pr.characters, { id: `char-${nanoid(8)}`, profile: payload.profile }] }));
            message.success(`已引入「${payload.profile.name}」`);
        } else if (payload.kind === "image" && payload.dataUrl) {
            const newChar: StudioCharacter = {
                id: `char-${nanoid(8)}`,
                profile: {
                    roleType: "scene",
                    name: payload.title || "引入资产",
                    appearance: "",
                    images: [{ id: `img-${nanoid(6)}`, slot: "hero", label: "主图", url: payload.dataUrl, storageKey: payload.storageKey }],
                },
            };
            patchProject(project.id, (pr) => ({ ...pr, characters: [...pr.characters, newChar] }));
            message.success(`已引入「${newChar.profile.name}」`);
        } else if (payload.kind === "text" && payload.content) {
            patchProject(project.id, (pr) => ({ ...pr, script: pr.script ? `${pr.script}\n${payload.content}` : payload.content }));
            message.success("已导入剧本文字");
        }
    };

    const handleCharFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = "";
        if (!file || !editingChar) return;
        setCharUploading(true);
        try {
            const uploaded = await uploadImage(file);
            setCharSlotImage(editingChar.id, activeCharSlot, uploaded.url, uploaded.storageKey);
        } catch (err) {
            message.error(err instanceof Error ? err.message : "上传失败");
        } finally {
            setCharUploading(false);
        }
    };

    const handleCharAudioUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = "";
        if (!file || !editingChar) return;
        const reader = new FileReader();
        reader.onload = () => {
            if (typeof reader.result === "string") {
                updateCharProfile(editingChar.id, { voiceUrl: reader.result, voiceName: file.name });
                message.success("已绑定参考音");
            }
        };
        reader.readAsDataURL(file);
    };

    const effectiveSplitModel = splitModel || config.model || "";
    const splitPoints = useMemo(() => {
        if (!creditsEnabled || !priceRules.length || !effectiveSplitModel) return null;
        return estimateTextPoints(priceRules, effectiveSplitModel);
    }, [creditsEnabled, priceRules, effectiveSplitModel]);
    const splitInsufficient = splitPoints != null && splitPoints > 0 && creditsBalance < splitPoints;

    const effectiveCharModel = charModel || config.imageModel || config.model || "";
    const charResItems = useMemo(() => getImageModelResolutionOptions(config, effectiveCharModel), [config, effectiveCharModel]);
    const activeCharRes = effectiveImageResolution(config, effectiveCharModel, charRes);
    const charPoints = useMemo(() => {
        if (!creditsEnabled || !priceRules.length || !effectiveCharModel) return null;
        return estimatePoints(priceRules, effectiveCharModel, activeCharRes || "auto");
    }, [creditsEnabled, priceRules, effectiveCharModel, activeCharRes]);

    const missingHeroChars = useMemo(() => (project?.characters || []).filter((c) => !c.profile.images?.[0]?.url), [project?.characters]);
    const batchCastPoints = charPoints != null ? charPoints * missingHeroChars.length : null;
    const batchCastInsufficient = batchCastPoints != null && batchCastPoints > 0 && creditsBalance < batchCastPoints;

    const generateOnePortrait = async (char: StudioCharacter, slot: CanvasCharacterImageSlot, signal: AbortSignal) => {
        const { profile } = char;
        const heroImg = profile.images?.find((i) => i.slot === "hero") || profile.images?.[0];
        const useRef = slot !== "hero" && Boolean(heroImg?.url);
        const def = getSlotDef(profile.roleType, slot);
        const prompt = buildCharacterSlotPrompt(profile, slot, useRef);

        const genCfg: AiConfig = {
            ...config,
            model: effectiveCharModel,
            imageModel: effectiveCharModel,
            size: def.ratio,
            count: "1",
            ...(activeCharRes ? { resolution: activeCharRes } : {}),
        };
        const items = useRef
            ? await requestEdit(
                  genCfg,
                  prompt,
                  [{ id: heroImg!.id, name: "hero.png", type: "image/png", dataUrl: heroImg!.url, storageKey: heroImg!.storageKey }],
                  undefined,
                  { signal },
              )
            : await requestGeneration(genCfg, prompt, { signal });
        if (signal.aborted) return;
        const first = items[0];
        if (!first) throw new Error("未返回图片");
        const uploaded = await (first.serverPersisted ? storeServerImage(first.serverPersisted) : uploadImage(first.dataUrl, { compress: false }));
        if (signal.aborted) return;
        setCharSlotImage(char.id, slot, uploaded.url, uploaded.storageKey);
        recordGenerationHistory({
            source: "studio",
            kind: "image",
            title: char.profile.name ? `${char.profile.name} · 定妆` : "角色定妆",
            prompt,
            model: effectiveCharModel || genCfg.imageModel || genCfg.model || "",
            url: uploaded.url,
            storageKey: uploaded.storageKey,
            mimeType: uploaded.mimeType || "image/png",
            width: uploaded.width || 0,
            height: uploaded.height || 0,
            dedupeKey: `studio:${uploaded.storageKey || uploaded.url}`,
        });
    };

    const handleGenerateCharSlot = async () => {
        if (!editingChar) return;
        if (!effectiveCharModel) {
            openConfigDialog(true);
            return;
        }
        const targetChar = editingChar;
        const targetSlot = activeCharSlot;
        const jobKey = `${targetChar.id}:${targetSlot}`;
        charAbortMapRef.current.get(jobKey)?.abort();
        const controller = new AbortController();
        charAbortMapRef.current.set(jobKey, controller);
        setCharBusyMap((prev) => ({ ...prev, [jobKey]: true }));
        try {
            await generateOnePortrait(targetChar, targetSlot, controller.signal);
            if (!controller.signal.aborted) {
                message.success(`「${targetChar.profile.name}」已生成${getSlotDef(targetChar.profile.roleType, targetSlot).genLabel}`);
            }
        } catch (err) {
            if (controller.signal.aborted || (err instanceof Error && /abort|cancel/i.test(`${err.name} ${err.message}`))) return;
            message.error(err instanceof Error ? err.message : "生成失败");
        } finally {
            if (charAbortMapRef.current.get(jobKey) === controller) {
                charAbortMapRef.current.delete(jobKey);
                setCharBusyMap((prev) => {
                    const next = { ...prev };
                    delete next[jobKey];
                    return next;
                });
            }
        }
    };

    const cancelCharSlotJob = (charId: string, slot: CanvasCharacterImageSlot) => {
        const jobKey = `${charId}:${slot}`;
        charAbortMapRef.current.get(jobKey)?.abort();
        charAbortMapRef.current.delete(jobKey);
        setCharBusyMap((prev) => {
            const next = { ...prev };
            delete next[jobKey];
            return next;
        });
    };

    const saveStudioCharToAssets = (char: StudioCharacter) => {
        const prof = char.profile;
        const cover = prof.images?.[0]?.url || "";
        const storageKey = prof.images?.[0]?.storageKey;
        if (!cover) return;
        addAsset({
            kind: "image",
            title: prof.name || "主体角色",
            coverUrl: cover,
            tags: ["character-card", prof.roleType],
            source: "Studio",
            data: { dataUrl: cover, storageKey, width: 512, height: 512, bytes: 0, mimeType: "image/png" },
            metadata: { source: "studio", characterProfile: prof },
        });
        message.success("已保存到「我的资产」");
    };

    const saveExportToAssets = (ex: StudioExportedFilm) => {
        addAsset({
            kind: "video",
            title: ex.title || "成片导出",
            coverUrl: "",
            tags: ["studio-export"],
            source: "Studio",
            data: {
                url: ex.url,
                width: ex.width || 1280,
                height: ex.height || 720,
                bytes: 0,
                mimeType: "video/mp4",
            },
            metadata: { source: "studio" },
        });
        message.success("成片已保存到「我的资产」");
    };

    const removeExport = (expId: string) => {
        if (!project) return;
        patchProject(project.id, (pr) => ({ ...pr, exports: pr.exports.filter((e) => e.id !== expId) }));
        if (activeExport?.id === expId) setActiveExport(null);
    };

    const handleBatchGenerateCast = async () => {
        if (!project || !missingHeroChars.length) return;
        if (!effectiveCharModel) {
            openConfigDialog(true);
            return;
        }
        if (batchCastInsufficient) {
            message.warning(`积分不足：需 ${batchCastPoints}，可用 ${creditsBalance}`);
            return;
        }
        batchCastAbortRef.current?.abort();
        const controller = new AbortController();
        batchCastAbortRef.current = controller;
        setBatchCastBusyIds(missingHeroChars.map((c) => c.id));
        try {
            await Promise.all(
                missingHeroChars.map(async (c) => {
                    if (controller.signal.aborted) return;
                    try {
                        await generateOnePortrait(c, "hero", controller.signal);
                    } catch (err) {
                        if (!controller.signal.aborted) message.error(`${c.profile.name}：${err instanceof Error ? err.message : "失败"}`);
                    } finally {
                        setBatchCastBusyIds((prev) => prev.filter((id) => id !== c.id));
                    }
                }),
            );
            if (!controller.signal.aborted) message.success("批量定妆完成");
        } finally {
            if (batchCastAbortRef.current === controller) {
                batchCastAbortRef.current = null;
                setBatchCastBusyIds([]);
            }
        }
    };

    // ---------- 一次 AI 解析：角色 + 场景 + 道具 + 分镜 + 自动绑定 ----------
    const handleAiParseScript = async () => {
        if (!project) return;
        const model = splitModel || config.model || "";
        if (!model) {
            openConfigDialog(true);
            return;
        }
        if (!project.script.trim()) {
            message.warning("请先输入或点选示例剧本");
            return;
        }
        parseAbortRef.current?.abort();
        const controller = new AbortController();
        parseAbortRef.current = controller;
        setParsing(true);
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
                                "你是资深短片导演与制片人。请把用户的故事/剧本拆解为纯 JSON 对象（不要 markdown 或任何解释），格式严格为：",
                                '{"characters":[{"roleType":"character|scene|prop","name":"名称","appearance":"具体外观服饰/环境光影描述","voiceNote":"音色备注(仅角色)","avoidTags":["需避免要素"]}],"shots":[{"shotSize":"远景|全景|中景|近景|特写","cameraMove":"固定|推|拉|摇|移|跟|环绕","durationSec":5,"prompt":"中文画面描述(含主体/动作/机位/光影)","dialogue":"台词或旁白(无则空串)","characterNames":["该镜出场的角色或场景名"]}]}',
                                "要求：characters 提取 1–6 个核心角色/场景；shots 拆出 3–8 个连贯镜头（durationSec 只能取 5、10、15）；characterNames 必须严格匹配 characters 中的 name。",
                            ].join("\n"),
                        },
                        { role: "user", content: project.script.trim() },
                    ],
                }),
            });
            if (!resp.ok) throw new Error(`解析失败（${resp.status}）`);
            const data = await resp.json();
            const parsed = parseFullScript(data?.choices?.[0]?.message?.content || "");
            if (!parsed.shots.length && !parsed.characters.length) throw new Error("未解析出有效内容，请重试");

            // 智能合并角色：同名已有角色绝不覆盖定妆照！
            const existingByName = new Map(project.characters.map((c) => [c.profile.name.trim(), c]));
            const mergedChars: StudioCharacter[] = [...project.characters];
            let addedCharCount = 0;
            for (const ch of parsed.characters) {
                const key = ch.name.trim();
                if (!existingByName.has(key)) {
                    const created: StudioCharacter = {
                        id: `char-${nanoid(8)}`,
                        profile: {
                            roleType: ch.roleType,
                            name: key,
                            appearance: ch.appearance,
                            voiceNote: ch.voiceNote || "",
                            avoidTags: ch.avoidTags || [],
                            images: [],
                        },
                    };
                    mergedChars.push(created);
                    existingByName.set(key, created);
                    addedCharCount += 1;
                }
            }

            // 生成分镜并自动绑定出场角色 ID
            const nextRows: CanvasStoryboardRow[] = parsed.shots.map((s, idx) => {
                const boundIds = (s.characterNames || [])
                    .map((n) => existingByName.get(n.trim())?.id)
                    .filter((id): id is string => Boolean(id));
                return {
                    id: `shot-${nanoid(6)}`,
                    shotNumber: `S${String(idx + 1).padStart(2, "0")}`,
                    shotSize: s.shotSize,
                    cameraMove: s.cameraMove,
                    durationSec: s.durationSec,
                    prompt: s.prompt,
                    dialogue: s.dialogue || "",
                    characterNodeIds: [...new Set(boundIds)],
                    frameStatus: "idle",
                };
            });

            patchProject(project.id, (pr) => ({
                ...pr,
                characters: mergedChars,
                ...(nextRows.length ? { rows: nextRows } : {}),
            }));
            message.success(`已提取 ${addedCharCount} 个新角色/场景 · ${nextRows.length} 个镜次`);
            setStep(mergedChars.length ? "cast" : "storyboard");
        } catch (err) {
            if (controller.signal.aborted || (err instanceof Error && /abort|cancel/i.test(`${err.name} ${err.message}`))) return;
            message.error(err instanceof Error ? err.message : "解析剧本失败");
        } finally {
            if (parseAbortRef.current === controller) {
                parseAbortRef.current = null;
                setParsing(false);
            }
        }
    };

    // ---------- Storyboard 适配 ----------
    const virtualCharNodes: CanvasNodeData[] = useMemo(
        () =>
            (project?.characters || []).map((c) => ({
                id: c.id,
                type: CanvasNodeType.CharacterCard,
                title: c.profile.name,
                position: { x: 0, y: 0 },
                width: 320,
                height: 420,
                metadata: { characterProfile: c.profile, content: c.profile.images?.[0]?.url },
            })),
        [project?.characters],
    );

    const virtualStoryboardNode: CanvasNodeData = useMemo(
        () => ({
            id: project?.id || "studio-sb",
            type: CanvasNodeType.Storyboard,
            title: project?.title || "分镜脚本",
            position: { x: 0, y: 0 },
            width: 960,
            height: 600,
            metadata: {
                storyboardScene: project?.title || "未命名短片",
                storyboardRows: project?.rows || [],
            },
        }),
        [project?.id, project?.title, project?.rows],
    );

    const patchStudioRow = (projId: string, rowId: string, patch: Partial<CanvasStoryboardRow>) => {
        patchProject(projId, (pr) => ({
            ...pr,
            rows: pr.rows.map((r) => (r.id === rowId ? { ...r, ...patch } : r)),
        }));
    };

    const handleRunStudioFrames = async (projId: string, rowIds?: string[], overrides?: StoryboardFrameOverrides, signal?: AbortSignal) => {
        const cur = projectsRef.current.find((pr) => pr.id === projId);
        if (!cur) return;
        const filterSet = rowIds?.length ? new Set(rowIds) : null;
        const targets = cur.rows.filter((r) => (!filterSet || filterSet.has(r.id)) && r.frameStatus !== "loading" && r.prompt.trim());
        if (!targets.length) return;
        const model = overrides?.model || config.imageModel || config.model;
        if (!model) {
            openConfigDialog(true);
            return;
        }
        const effCfg: AiConfig = {
            ...config,
            model,
            imageModel: model,
            size: overrides?.size || "16:9",
            count: "1",
            ...(overrides?.resolution ? { resolution: overrides.resolution } : {}),
        };
        for (const r of targets) patchStudioRow(projId, r.id, { frameStatus: "loading" });

        await Promise.all(
            targets.map(async (row) => {
                if (signal?.aborted) {
                    patchStudioRow(projId, row.id, { frameStatus: row.frameUrl ? "success" : "idle" });
                    return;
                }
                try {
                    const charNotes: string[] = [];
                    const refs: ReferenceImage[] = [];
                    for (const cid of row.characterNodeIds || []) {
                        const ch = cur.characters.find((c) => c.id === cid)?.profile;
                        if (!ch) continue;
                        if (ch.appearance.trim()) charNotes.push(`[角色 ${ch.name}]: ${ch.appearance.trim()}`);
                        if (ch.avoidTags?.length) charNotes.push(`[${ch.name} 严格避免]: ${ch.avoidTags.join("、")}`);
                        const hero = ch.images?.[0];
                        if (hero?.url) refs.push({ id: `${cid}:${hero.id}`, name: `${ch.name}.png`, type: "image/png", dataUrl: hero.url, storageKey: hero.storageKey });
                    }
                    const moveHint = row.cameraMove && row.cameraMove !== "固定" ? `，${row.cameraMove}镜头视角` : "";
                    const fullPrompt = [`${row.shotSize}景别构图${moveHint}，${row.prompt.trim()}`, ...charNotes].join("\n");
                    const img = refs.length
                        ? (await requestEdit(effCfg, fullPrompt, refs, undefined, signal ? { signal } : undefined))[0]
                        : (await requestGeneration(effCfg, fullPrompt, signal ? { signal } : undefined))[0];
                    if (signal?.aborted) {
                        patchStudioRow(projId, row.id, { frameStatus: row.frameUrl ? "success" : "idle" });
                        return;
                    }
                    const uploaded = await (img.serverPersisted ? storeServerImage(img.serverPersisted) : uploadImage(img.dataUrl, { compress: false }));
                    if (signal?.aborted) return;
                    patchStudioRow(projId, row.id, {
                        frameStatus: "success",
                        frameUrl: uploaded.url,
                        frameNodeId: uploaded.storageKey || row.id,
                        frameStorageKey: uploaded.storageKey,
                    });
                    recordGenerationHistory({
                        source: "studio",
                        kind: "image",
                        title: row.shotNumber ? `镜 ${row.shotNumber} · 首帧` : "分镜首帧",
                        prompt: fullPrompt,
                        model: effCfg.imageModel || effCfg.model || "",
                        url: uploaded.url,
                        storageKey: uploaded.storageKey,
                        mimeType: uploaded.mimeType || "image/png",
                        width: uploaded.width || 0,
                        height: uploaded.height || 0,
                        projectId: projId,
                        dedupeKey: `studio:${uploaded.storageKey || uploaded.url}`,
                    });
                } catch (err) {
                    if (signal?.aborted || (err instanceof Error && /abort|cancel/i.test(`${err.name} ${err.message}`))) {
                        patchStudioRow(projId, row.id, { frameStatus: row.frameUrl ? "success" : "idle" });
                        return;
                    }
                    message.error(err instanceof Error ? err.message : "首帧生成失败");
                    patchStudioRow(projId, row.id, { frameStatus: "error" });
                }
            }),
        );
    };

    const handleRunStudioVideos = async (projId: string, rowIds?: string[], overrides?: StoryboardVideoOverrides, signal?: AbortSignal) => {
        const cur = projectsRef.current.find((pr) => pr.id === projId);
        if (!cur) return;
        const filterSet = rowIds?.length ? new Set(rowIds) : null;
        const targets = cur.rows.filter((r) => (!filterSet || filterSet.has(r.id)) && r.videoStatus !== "loading" && r.frameUrl);
        if (!targets.length) return;
        const model = overrides?.model || config.videoModel || config.model;
        if (!model) {
            openConfigDialog(true);
            return;
        }
        for (const r of targets) patchStudioRow(projId, r.id, { videoStatus: "loading" });

        for (let i = 0; i < targets.length; i += 1) {
            const row = targets[i];
            if (signal?.aborted) {
                for (let j = i; j < targets.length; j += 1) {
                    const rem = targets[j];
                    patchStudioRow(projId, rem.id, { videoStatus: rem.videoUrl ? "success" : "idle" });
                }
                break;
            }
            try {
                const bound = (row.characterNodeIds || []).map((cid) => cur.characters.find((c) => c.id === cid)?.profile).filter((x): x is CanvasCharacterProfile => Boolean(x));
                const refAudios: ReferenceAudio[] = bound
                    .filter((c) => Boolean(c.voiceUrl))
                    .slice(0, 1)
                    .map((c, idx) => ({ id: `st-voice-${row.id}-${idx}`, name: c.voiceName || `${c.name}.mp3`, type: "audio/mpeg", url: c.voiceUrl! }));
                const dialogueText = (row.dialogue || "").trim();
                const vidSpec = findCustomVideoModelSpec(config.channels, model);
                const { mode: effectiveRefMode, sendRefAudio } = resolveEffectiveStoryboardVideoMode({
                    preferredMode: overrides?.videoRefMode || "fl",
                    hasRefAudio: refAudios.length > 0,
                    spec: vidSpec,
                    rowModeOverride: row.videoRefMode,
                });
                const cfg: AiConfig = {
                    ...config,
                    model,
                    videoModel: model,
                    videoSeconds: String(row.durationSec || 5),
                    videoRefMode: effectiveRefMode,
                    ...(overrides?.vquality ? { vquality: overrides.vquality } : {}),
                    ...(overrides?.size ? { size: overrides.size } : {}),
                    ...(overrides?.videoSeed != null ? { videoSeed: overrides.videoSeed } : {}),
                    ...(typeof overrides?.videoMartialArts === "boolean" ? { videoMartialArts: String(overrides.videoMartialArts) } : {}),
                    ...(overrides?.videoMotionSpeed != null ? { videoMotionSpeed: overrides.videoMotionSpeed } : {}),
                    ...(dialogueText ? { videoGenerateAudio: "true" } : {}),
                };
                const prompt = buildStoryboardVideoPrompt({
                    shotSize: row.shotSize,
                    cameraMove: row.cameraMove,
                    prompt: row.prompt,
                    dialogue: row.dialogue,
                    boundProfiles: bound,
                    lockFirstFrame: effectiveRefMode === "fl",
                });
                // 传 storageKey + url 让 resolveAgnesImageUrl 走平台自建 public-link / 本地 data URI，避免落到失效的 uguu.se
                const fsStorageKey = row.frameStorageKey || (row.frameNodeId?.includes(":") ? row.frameNodeId : undefined);
                const refs: ReferenceImage[] = [
                    {
                        id: row.frameNodeId || row.id,
                        name: `${row.shotNumber}.png`,
                        type: "image/png",
                        dataUrl: row.frameUrl!,
                        url: row.frameUrl!,
                        storageKey: fsStorageKey,
                    },
                ];
                const res = await requestVideoGeneration(cfg, prompt, refs, [], sendRefAudio ? refAudios : [], {
                    ...(signal ? { signal } : {}),
                    onGenerationTask: (task) => rememberNodeVideoTask(studioTaskBucket(projId), row.id, task),
                });
                if (signal?.aborted) {
                    clearStudioVideoTask(projId, row.id);
                    for (let j = i; j < targets.length; j += 1) {
                        const rem = targets[j];
                        patchStudioRow(projId, rem.id, { videoStatus: rem.videoUrl ? "success" : "idle" });
                    }
                    break;
                }
                const stored = await storeGeneratedVideo(res);
                clearStudioVideoTask(projId, row.id);
                patchStudioRow(projId, row.id, { videoStatus: "success", videoUrl: stored.url, videoStorageKey: stored.storageKey, videoNodeId: stored.storageKey });
                recordGenerationHistory({
                    source: "studio",
                    kind: "video",
                    title: row.shotNumber ? `镜 ${row.shotNumber}` : "成片工坊视频",
                    prompt,
                    model: cfg.videoModel || cfg.model || "",
                    url: stored.url,
                    storageKey: stored.storageKey,
                    mimeType: stored.mimeType || "video/mp4",
                    width: stored.width || 0,
                    height: stored.height || 0,
                    projectId: projId,
                    dedupeKey: `studio:${stored.storageKey || stored.url}`,
                });
            } catch (err) {
                clearStudioVideoTask(projId, row.id);
                if (signal?.aborted || (err instanceof Error && /abort|cancel/i.test(`${err.name} ${err.message}`))) {
                    for (let j = i; j < targets.length; j += 1) {
                        const rem = targets[j];
                        patchStudioRow(projId, rem.id, { videoStatus: rem.videoUrl ? "success" : "idle" });
                    }
                    break;
                }
                message.error(err instanceof Error ? err.message : "视频生成失败");
                patchStudioRow(projId, row.id, { videoStatus: "error" });
            }
        }
    };

    const readyClips = useMemo(() => (project?.rows || []).filter((r) => Boolean(r.videoUrl || r.frameUrl)), [project?.rows]);
    const panelBg = isDark ? "rgba(255,255,255,0.042)" : "#f6f7f9";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#eceef2";
    const inputBg = isDark ? "rgba(0,0,0,0.24)" : "#ffffff";
    const editingSlotImg = editingChar?.profile.images?.find((i) => i.slot === activeCharSlot);
    const editingSlotKey = editingChar ? `${editingChar.id}:${activeCharSlot}` : "";
    const editingSlotBusy = Boolean(editingSlotKey && charBusyMap[editingSlotKey]);
    const isCharAnyBusy = (charId: string) =>
        batchCastBusyIds.includes(charId) || Object.keys(charBusyMap).some((k) => k.startsWith(`${charId}:`));

    return (
        <div className="flex h-full min-h-0 w-full flex-col overflow-hidden" style={{ color: p.text }}>
            <input ref={charFileRef} type="file" accept="image/*" className="hidden" onChange={(e) => void handleCharFileUpload(e)} />
            <input ref={charAudioRef} type="file" accept="audio/*" className="hidden" onChange={handleCharAudioUpload} />

            {/* ── 极简透明顶栏（标题紧贴下拉箭头，无多余外框） ── */}
            <header
                className="grid h-14 shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-4 border-b px-6"
                style={{ borderColor: p.divider }}
            >
                <div className="flex min-w-0 items-center">
                    <Dropdown
                        open={projectMenuOpen}
                        onOpenChange={setProjectMenuOpen}
                        placement="bottomLeft"
                        trigger={[]}
                        overlayStyle={{ minWidth: 212 }}
                        menu={{
                            items: [
                                ...projects.map((pr) => ({
                                    key: pr.id,
                                    label: (
                                        <div className="group/item flex items-center justify-between gap-3 py-0.5">
                                            <span className="max-w-[144px] truncate">{pr.title || "未命名短片"}</span>
                                            <div className="flex shrink-0 items-center gap-1">
                                                {pr.id === project?.id ? <Check className="size-3.5" /> : null}
                                                {projects.length > 1 ? (
                                                    <Popconfirm
                                                        title={`删除「${pr.title || "未命名短片"}」？`}
                                                        okText="删除"
                                                        cancelText="取消"
                                                        okButtonProps={{ danger: true, type: "primary", autoInsertSpace: false, style: { color: "#ffffff" } }}
                                                        cancelButtonProps={{ autoInsertSpace: false }}
                                                        onConfirm={(e) => {
                                                            e?.stopPropagation();
                                                            deleteProject(pr.id);
                                                        }}
                                                        onCancel={(e) => e?.stopPropagation()}
                                                    >
                                                        <button
                                                            type="button"
                                                            aria-label="删除项目"
                                                            onClick={(e) => e.stopPropagation()}
                                                            className="grid size-5 cursor-pointer place-items-center rounded opacity-0 transition hover:text-red-500 group-hover/item:opacity-75 hover:!opacity-100"
                                                        >
                                                            <Trash2 className="size-3" />
                                                        </button>
                                                    </Popconfirm>
                                                ) : null}
                                            </div>
                                        </div>
                                    ),
                                    onClick: () => {
                                        setActiveProjectId(pr.id);
                                        setProjectMenuOpen(false);
                                    },
                                })),
                                { type: "divider" as const },
                                {
                                    key: "__new__",
                                    label: (
                                        <div className="flex items-center gap-1.5 py-0.5">
                                            <Plus className="size-3.5 opacity-70" />
                                            <span>新建短片</span>
                                        </div>
                                    ),
                                    onClick: () => {
                                        setProjectMenuOpen(false);
                                        createProject();
                                    },
                                },
                            ],
                        }}
                    >
                        <div className="flex h-8 min-w-0 items-center gap-1 rounded-[8px] px-2 transition hover:bg-black/[0.04] dark:hover:bg-white/[0.05]">
                            <Clapperboard className="size-4 shrink-0 opacity-70" style={{ color: p.text }} />
                            <input
                                type="text"
                                value={project?.title || ""}
                                onChange={(e) => project && patchProject(project.id, (pr) => ({ ...pr, title: e.target.value }))}
                                placeholder="未命名短片"
                                className="max-w-[200px] min-w-[48px] bg-transparent px-1 py-0.5 text-[13.5px] font-semibold tracking-tight outline-none"
                                style={{ color: p.text, fieldSizing: "content" } as React.CSSProperties}
                            />
                            <button
                                type="button"
                                aria-label="切换项目"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    setProjectMenuOpen((v) => !v);
                                }}
                                className="grid size-5 shrink-0 cursor-pointer place-items-center rounded-[5px] transition hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
                                style={{ color: p.muted }}
                            >
                                <ChevronDown className={`size-3.5 transition-transform ${projectMenuOpen ? "rotate-180" : ""}`} />
                            </button>
                        </div>
                    </Dropdown>
                </div>

                <nav aria-label="创作步骤" className="flex items-center gap-2">
                    {([
                        { key: "script" as const, num: 1, label: "剧本", count: 0 },
                        { key: "cast" as const, num: 2, label: "角色", count: project?.characters.length || 0 },
                        { key: "storyboard" as const, num: 3, label: "分镜", count: project?.rows.length || 0 },
                        ...(userFeatures.shortFilm ? [{ key: "compose" as const, num: 4, label: "成片", count: 0 }] : []),
                    ]).map((it, idx, arr) => {
                        const activeIdx = arr.findIndex((x) => x.key === step);
                        const isDone = idx < activeIdx;
                        const isCur = idx === activeIdx;
                        return (
                            <div key={it.key} className="flex items-center gap-2">
                                <button
                                    type="button"
                                    onClick={() => setStep(it.key)}
                                    className="group inline-flex cursor-pointer items-center gap-1.5 transition"
                                >
                                    <span
                                        className="grid size-[18px] shrink-0 place-items-center rounded-full font-mono text-[10px] font-semibold transition"
                                        style={
                                            isCur
                                                ? {
                                                      backgroundColor: isDark ? "#fafafa" : "#171717",
                                                      color: isDark ? "#171717" : "#ffffff",
                                                  }
                                                : isDone
                                                  ? {
                                                        backgroundColor: isDark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.1)",
                                                        color: p.text,
                                                    }
                                                  : {
                                                        border: `1px solid ${isDark ? "rgba(255,255,255,0.22)" : "rgba(0,0,0,0.18)"}`,
                                                        color: p.muted,
                                                    }
                                        }
                                    >
                                        {isDone ? <Check className="size-2.5" strokeWidth={3} /> : it.num}
                                    </span>
                                    <span
                                        className="whitespace-nowrap text-[12.5px] transition"
                                        style={{
                                            color: isCur ? p.text : isDone ? (isDark ? "rgba(255,255,255,0.78)" : "rgba(0,0,0,0.72)") : p.muted,
                                            fontWeight: isCur ? 600 : 400,
                                        }}
                                    >
                                        {it.label}
                                    </span>
                                    {it.count > 0 ? (
                                        <span className="font-mono text-[10.5px] tabular-nums" style={{ color: p.faint }}>
                                            {it.count}
                                        </span>
                                    ) : null}
                                </button>
                                {idx < arr.length - 1 ? (
                                    <span
                                        className="h-px w-6 transition-colors"
                                        style={{
                                            backgroundColor:
                                                idx < activeIdx
                                                    ? isDark
                                                        ? "rgba(255,255,255,0.42)"
                                                        : "rgba(0,0,0,0.38)"
                                                    : p.divider,
                                        }}
                                    />
                                ) : null}
                            </div>
                        );
                    })}
                </nav>

                <div className="flex items-center justify-end">
                    <button
                        type="button"
                        onClick={createProject}
                        className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[8px] border px-3 text-xs font-medium transition hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                        style={{ borderColor: p.divider, color: p.muted }}
                    >
                        <Plus className="size-3.5" />
                        <span>新建短片</span>
                    </button>
                </div>
            </header>

            {/* ── 主体区域（内容自然呼吸，告别整屏死黑大盒子） ── */}
            <div className="min-h-0 flex-1 overflow-hidden">
                {/* Step 1: 居中优雅编辑器（自适应高度，无多余嵌套灰框） */}
                {step === "script" && project ? (
                    <div className="thin-scrollbar flex h-full flex-col items-center justify-center overflow-y-auto px-6 py-10">
                        <div className="flex w-full max-w-[920px] xl:max-w-[980px] flex-col gap-6">
                            <div className="space-y-2 text-center">
                                <h1 className="text-[26px] xl:text-[28px] font-semibold tracking-tight" style={{ color: p.text }}>
                                    从一段故事开始
                                </h1>
                                <p className="text-[13.5px]" style={{ color: p.muted }}>
                                    写下梗概或对白，AI 自动提取角色、场景并拆分分镜
                                </p>
                            </div>

                            <section className="overflow-hidden rounded-[16px] border border-black/[0.08] bg-white shadow-sm dark:border-white/[0.09] dark:bg-[#18191e]">
                                <div className="flex items-center justify-between gap-2 border-b px-5 py-3" style={{ borderColor: p.divider }}>
                                    <span className="text-xs font-medium" style={{ color: p.muted }}>
                                        故事与剧本
                                    </span>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        {SCRIPT_STARTERS.map((st) => (
                                            <button
                                                key={st.label}
                                                type="button"
                                                onClick={() =>
                                                    patchProject(project.id, (pr) => ({
                                                        ...pr,
                                                        title: pr.title === "我的第一条短片" || pr.title.startsWith("新短片") ? st.title : pr.title,
                                                        script: st.script,
                                                    }))
                                                }
                                                className="h-6 cursor-pointer rounded-full px-2.5 text-[11px] font-medium transition hover:opacity-90"
                                                style={{ backgroundColor: panelBg, color: p.muted }}
                                            >
                                                {st.label}
                                            </button>
                                        ))}
                                    </div>
                                </div>

                                <textarea
                                    rows={8}
                                    value={project.script}
                                    onChange={(e) => patchProject(project.id, (pr) => ({ ...pr, script: e.target.value }))}
                                    placeholder="例如：夕阳下的海滨木栈道，短发女生林夏站在栏杆旁眺望金色海面。男生陆沉走近微笑：“今天天气真好，一起看日落吧。”"
                                    className="min-h-[240px] xl:min-h-[280px] max-h-[460px] w-full resize-none bg-transparent px-6 py-5 text-[15px] leading-[1.9] outline-none placeholder:opacity-40"
                                    style={{ color: p.text, fieldSizing: "content" } as React.CSSProperties}
                                />

                                <div className="flex flex-wrap items-center justify-between gap-3 px-4 pb-3.5 pt-1">
                                    <div className="min-w-[160px] max-w-[240px]">
                                        <ModelPicker
                                            variant="ghost"
                                            plainLabel
                                            modelScope="builtin"
                                            config={config}
                                            value={splitModel || config.model || ""}
                                            onChange={(next) => {
                                                setSplitModel(next);
                                                writeSmartToolPrefs("storyboard", { chatModel: next });
                                            }}
                                            capability="text"
                                            onMissingConfig={() => openConfigDialog(true)}
                                            className="!h-8 !text-xs"
                                        />
                                    </div>

                                    <div className="flex items-center gap-2.5">
                                        {!parsing && splitPoints != null ? (
                                            <Tooltip
                                                placement="top"
                                                title={
                                                    splitInsufficient
                                                        ? `积分不足：本次需 ${splitPoints} 积分，可用 ${creditsBalance}`
                                                        : splitPoints === 0
                                                          ? "本次免费"
                                                          : `本次预计消耗 ${splitPoints} 积分`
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
                                        {!userFeatures.textGen ? null : parsing ? (
                                            <Tooltip placement="top" title="点击取消解析">
                                                <Button danger type="primary" autoInsertSpace={false} style={{ color: "#fff" }} icon={<Square className="size-2.5 fill-current" />} onClick={() => parseAbortRef.current?.abort()}>
                                                    <span className="tabular-nums">解析中{parseElapsedSec}s</span>
                                                </Button>
                                            </Tooltip>
                                        ) : (
                                            <Button
                                                type="primary"
                                                autoInsertSpace={false}
                                                disabled={!project.script.trim() || splitInsufficient}
                                                onClick={() => void handleAiParseScript()}
                                            >
                                                解析剧本
                                            </Button>
                                        )}
                                    </div>
                                </div>
                            </section>

                            {project.characters.length > 0 || project.rows.some((r) => r.prompt.trim()) ? (
                                <div className="flex items-center justify-center gap-3 text-xs" style={{ color: p.faint }}>
                                    <span>当前已整理 {project.characters.length} 个角色/场景 · {project.rows.length} 个镜次</span>
                                    <button
                                        type="button"
                                        onClick={() => setStep("cast")}
                                        className="inline-flex cursor-pointer items-center gap-1 font-medium transition hover:opacity-100"
                                        style={{ color: p.text }}
                                    >
                                        继续查看
                                        <ArrowRight className="size-3" />
                                    </button>
                                </div>
                            ) : null}
                        </div>
                    </div>
                ) : step === "cast" && project ? (
                    /* Step 2: 宽松精致的角色与场景画廊（统一四列卡片网格，标题与右侧按钮垂直居中对齐） */
                    <div className="thin-scrollbar h-full overflow-y-auto px-6 py-7">
                        <div className="mx-auto flex max-w-[1080px] flex-col gap-6">
                            <div className="flex flex-wrap items-center justify-between gap-4">
                                <div className="space-y-1">
                                    <div className="flex items-baseline gap-2.5">
                                        <h1 className="text-[20px] font-semibold leading-tight tracking-tight" style={{ color: p.text }}>
                                            角色与场景
                                        </h1>
                                        <span className="font-mono text-xs" style={{ color: p.faint }}>
                                            {project.characters.length}
                                        </span>
                                    </div>
                                    <p className="text-[12.5px] leading-snug" style={{ color: p.muted }}>
                                        确认全片角色与场景形象，确保后续分镜风格统一
                                    </p>
                                </div>

                                <div className="flex items-center gap-2">
                                    <Button autoInsertSpace={false} icon={<FolderOpen className="size-3.5" />} onClick={() => { setAssetPickerTarget("library"); setAssetPickerOpen(true); }}>
                                        资产库
                                    </Button>

                                    {missingHeroChars.length > 0 ? (
                                        batchCastBusyIds.length > 0 ? (
                                            <Button danger type="primary" autoInsertSpace={false} style={{ color: "#fff" }} onClick={() => batchCastAbortRef.current?.abort()}>
                                                取消定妆
                                            </Button>
                                        ) : (
                                            <Tooltip title={batchCastPoints != null ? `预计消耗 ${batchCastPoints} 积分，可用 ${creditsBalance}` : undefined}>
                                                <Button
                                                    autoInsertSpace={false}
                                                    disabled={batchCastInsufficient}
                                                    onClick={() => void handleBatchGenerateCast()}
                                                    icon={<Sparkles className="size-3.5" />}
                                                >
                                                    <span className="inline-flex items-center leading-none">批量定妆 ({missingHeroChars.length})</span>
                                                    {batchCastPoints != null ? (
                                                        <span className="ml-1.5 inline-flex items-center gap-[2px] text-xs font-medium tabular-nums leading-none opacity-75">
                                                            <CreditSymbol className="text-[11px]" />
                                                            <span className="inline-flex items-center leading-none">{batchCastPoints}</span>
                                                        </span>
                                                    ) : null}
                                                </Button>
                                            </Tooltip>
                                        )
                                    ) : null}

                                    <Button type="primary" autoInsertSpace={false} onClick={() => setStep("storyboard")}>
                                        进入分镜
                                        <ArrowRight className="ml-1 size-3.5" />
                                    </Button>
                                </div>
                            </div>

                            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
                                {project.characters.map((c) => {
                                    const cover = c.profile.images?.[0];
                                    const isBusy = isCharAnyBusy(c.id);
                                    const roleText = c.profile.roleType === "scene" ? "场景" : c.profile.roleType === "prop" ? "道具" : "角色";
                                    return (
                                        <div
                                            key={c.id}
                                            onClick={() => {
                                                setActiveCharSlot("hero");
                                                setEditingCharId(c.id);
                                            }}
                                            className="group relative flex h-[272px] cursor-pointer flex-col overflow-hidden rounded-[14px] border border-black/[0.08] bg-white transition hover:-translate-y-0.5 dark:border-white/[0.09] dark:bg-[#18191e]"
                                            style={{ clipPath: "inset(0 round 14px)" }}
                                        >
                                            {isBusy ? (
                                                <div className="flex size-full flex-col items-center justify-center gap-2.5 text-xs" style={{ color: p.muted }}>
                                                    <LoaderCircle className="size-6 animate-spin" />
                                                    <span>定妆中…</span>
                                                </div>
                                            ) : cover?.url ? (
                                                <>
                                                    <img src={thumbnailUrl(cover.url, cover.storageKey)} alt={c.profile.name} className="size-full object-cover object-top" />
                                                    <div
                                                        className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 px-3 pb-3 pt-12"
                                                        style={{ background: "linear-gradient(to top, rgba(10,10,12,0.88) 0%, rgba(10,10,12,0.45) 55%, transparent 100%)" }}
                                                    >
                                                        <div className="min-w-0 flex-1 truncate text-[14px] font-semibold text-white">{c.profile.name}</div>
                                                        <div className="flex shrink-0 items-center gap-1.5 opacity-0 transition group-hover:opacity-100">
                                                            <Tooltip title="加入我的资产" color="rgba(20,20,20,0.95)">
                                                                <button
                                                                    type="button"
                                                                    aria-label="加入我的资产"
                                                                    onClick={(e) => {
                                                                        e.stopPropagation();
                                                                        saveStudioCharToAssets(c);
                                                                    }}
                                                                    className="grid size-[26px] cursor-pointer place-items-center rounded-full border shadow-sm backdrop-blur-md transition hover:scale-105"
                                                                    style={{
                                                                        background: "rgba(18,18,20,0.74)",
                                                                        color: "#f5f5f5",
                                                                        borderColor: "rgba(255,255,255,0.16)",
                                                                    }}
                                                                >
                                                                    <FolderPlus className="size-3.5" />
                                                                </button>
                                                            </Tooltip>
                                                            <Popconfirm
                                                                title={`删除「${c.profile.name}」？`}
                                                                okText="删除"
                                                                cancelText="取消"
                                                                okButtonProps={{ danger: true, type: "primary", autoInsertSpace: false, style: { color: "#ffffff" } }}
                                                                cancelButtonProps={{ autoInsertSpace: false }}
                                                                onConfirm={(e) => {
                                                                    e?.stopPropagation();
                                                                    removeCharacter(c.id);
                                                                }}
                                                                onCancel={(e) => e?.stopPropagation()}
                                                            >
                                                                <button
                                                                    type="button"
                                                                    aria-label="删除"
                                                                    onClick={(e) => e.stopPropagation()}
                                                                    className="grid size-[26px] cursor-pointer place-items-center rounded-full border text-white shadow-sm backdrop-blur-md transition hover:scale-105"
                                                                    style={{
                                                                        background: "rgba(220,38,38,0.85)",
                                                                        borderColor: "rgba(255,255,255,0.16)",
                                                                    }}
                                                                >
                                                                    <Trash2 className="size-3" />
                                                                </button>
                                                            </Popconfirm>
                                                        </div>
                                                    </div>
                                                </>
                                            ) : (
                                                <div className="flex size-full flex-col items-center justify-center px-5 py-6 text-center">
                                                    <span className="grid size-14 shrink-0 place-items-center rounded-full" style={{ backgroundColor: subtleBtnBg, color: p.muted }}>
                                                        {c.profile.roleType === "scene" ? <ImageIcon className="size-6 stroke-[1.6]" /> : c.profile.roleType === "prop" ? <Package className="size-6 stroke-[1.6]" /> : <User className="size-6 stroke-[1.6]" />}
                                                    </span>
                                                    <div className="mt-4 w-full truncate text-[14.5px] font-semibold tracking-tight" style={{ color: p.text }}>
                                                        {c.profile.name || "未命名"}
                                                    </div>
                                                    <div className="mt-2 line-clamp-2 text-[12px] leading-[1.65]" style={{ color: p.muted }}>
                                                        {c.profile.appearance || "点击补充外貌描述并生成定妆照"}
                                                    </div>
                                                    <span
                                                        className="mt-4 inline-flex h-6 items-center rounded-full px-3 text-[11px] font-medium opacity-75 transition group-hover:opacity-100"
                                                        style={{ backgroundColor: panelBg, color: p.text }}
                                                    >
                                                        编辑与定妆
                                                    </span>
                                                    <div className="absolute bottom-3 right-3 opacity-0 transition group-hover:opacity-100">
                                                        <Popconfirm
                                                            title={`删除「${c.profile.name}」？`}
                                                            okText="删除"
                                                            cancelText="取消"
                                                            okButtonProps={{ danger: true, type: "primary", autoInsertSpace: false, style: { color: "#ffffff" } }}
                                                            cancelButtonProps={{ autoInsertSpace: false }}
                                                            onConfirm={(e) => {
                                                                e?.stopPropagation();
                                                                removeCharacter(c.id);
                                                            }}
                                                            onCancel={(e) => e?.stopPropagation()}
                                                        >
                                                            <button
                                                                type="button"
                                                                aria-label="删除"
                                                                onClick={(e) => e.stopPropagation()}
                                                                className="grid size-[26px] cursor-pointer place-items-center rounded-full text-white shadow-sm backdrop-blur-md transition hover:scale-105"
                                                                style={{ backgroundColor: "rgba(220,38,38,0.88)" }}
                                                            >
                                                                <Trash2 className="size-3" />
                                                            </button>
                                                        </Popconfirm>
                                                    </div>
                                                </div>
                                            )}

                                            <span
                                                className="absolute left-3 top-3 inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10.5px] font-medium backdrop-blur-md"
                                                style={{ backgroundColor: cover?.url ? "rgba(15,15,18,0.68)" : panelBg, color: cover?.url ? "#fff" : p.muted }}
                                            >
                                                {roleText}
                                                {c.profile.voiceUrl ? <Volume2 className="size-2.5 text-emerald-400" /> : null}
                                            </span>
                                        </div>
                                    );
                                })}

                                {/* 与内容卡完全等高的柔和新建角色 / 场景虚线卡 */}
                                <button
                                    type="button"
                                    onClick={() => addBlankCharacter("character")}
                                    className="flex h-[272px] cursor-pointer flex-col items-center justify-center gap-3 rounded-[14px] border border-dashed border-black/[0.15] transition hover:border-black/35 hover:bg-black/[0.02] dark:border-white/[0.15] dark:hover:border-white/30 dark:hover:bg-white/[0.02]"
                                    style={{ color: p.muted }}
                                >
                                    <span className="grid size-11 place-items-center rounded-full" style={{ backgroundColor: subtleBtnBg }}>
                                        <Plus className="size-5" />
                                    </span>
                                    <span className="text-[13px] font-medium">新建角色</span>
                                </button>

                                <button
                                    type="button"
                                    onClick={() => addBlankCharacter("scene")}
                                    className="flex h-[272px] cursor-pointer flex-col items-center justify-center gap-3 rounded-[14px] border border-dashed border-black/[0.15] transition hover:border-black/35 hover:bg-black/[0.02] dark:border-white/[0.15] dark:hover:border-white/30 dark:hover:bg-white/[0.02]"
                                    style={{ color: p.muted }}
                                >
                                    <span className="grid size-11 place-items-center rounded-full" style={{ backgroundColor: subtleBtnBg }}>
                                        <ImageIcon className="size-5" />
                                    </span>
                                    <span className="text-[13px] font-medium">新建场景</span>
                                </button>
                            </div>
                        </div>
                    </div>
                ) : step === "storyboard" && project ? (
                    <div className="h-full p-4">
                        <section className="h-full overflow-hidden rounded-[12px] border border-black/[0.08] bg-white dark:border-white/[0.08] dark:bg-[#18191e]">
                            <StoryboardNodeContent
                                node={virtualStoryboardNode}
                                config={config}
                                characterNodes={virtualCharNodes}
                                hideHeaderActions
                                layout="split"
                                onMissingConfig={() => openConfigDialog(true)}
                                onConfigChange={(_id, patch) =>
                                    patchProject(project.id, (pr) => ({
                                        ...pr,
                                        ...(patch.storyboardScene !== undefined ? { title: patch.storyboardScene || pr.title } : {}),
                                        ...(patch.storyboardRows !== undefined ? { rows: patch.storyboardRows } : {}),
                                    }))
                                }
                                onRunFrames={(_id, rowIds, overrides, signal) => void handleRunStudioFrames(project.id, rowIds, overrides, signal)}
                                onRunVideos={(_id, rowIds, overrides, signal) => void handleRunStudioVideos(project.id, rowIds, overrides, signal)}
                                onOpenShortFilm={() => setStep("compose")}
                                onPreviewImages={(items, current) => setPreviewState({ items, current })}
                            />
                        </section>
                    </div>
                ) : project ? (
                    /* Step 4: 空态居中精致小卡，有镜头时直接内嵌真视频合成台 */
                    readyClips.length === 0 ? (
                        <div className="flex h-full items-center justify-center p-6">
                            <div className="flex w-full max-w-[440px] flex-col items-center gap-4 rounded-[16px] border border-black/[0.08] bg-white px-8 py-10 text-center shadow-sm dark:border-white/[0.08] dark:bg-[#18191e]">
                                <span className="grid size-12 place-items-center rounded-2xl" style={{ backgroundColor: subtleBtnBg, color: p.muted }}>
                                    <Film className="size-5" />
                                </span>
                                <div className="space-y-1.5">
                                    <div className="text-[16px] font-semibold">还没有可合成的镜头</div>
                                    <div className="text-[12.5px] leading-[1.65]" style={{ color: p.muted }}>
                                        在「3 分镜」生成至少一个首帧或视频后，即可在这里剪辑并导出成片
                                    </div>
                                </div>
                                <Button type="primary" autoInsertSpace={false} className="mt-1" onClick={() => setStep("storyboard")}>
                                    前往分镜
                                </Button>
                            </div>
                        </div>
                    ) : (
                        <div className="flex h-full min-h-0 flex-col overflow-hidden p-4">
                            <section className="flex h-full min-h-0 flex-1 flex-col overflow-hidden rounded-[12px] border border-black/[0.08] bg-white p-4 dark:border-white/[0.08] dark:bg-[#18191e]">
                                <StoryboardComposeDialog
                                    open
                                    inline
                                    storyboardNode={virtualStoryboardNode}
                                    allNodes={virtualCharNodes}
                                    audioNodes={[]}
                                    projectId=""
                                    headerExtra={
                                        project.exports.length > 0 ? (
                                            <button
                                                type="button"
                                                onClick={() => setExportsDrawerOpen(true)}
                                                className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[7px] px-2.5 text-xs font-medium transition hover:opacity-90"
                                                style={{ backgroundColor: subtleBtnBg, color: p.text }}
                                            >
                                                <span>导出记录</span>
                                                <span className="text-[11px] font-medium tabular-nums opacity-70">{project.exports.length}</span>
                                            </button>
                                        ) : null
                                    }
                                    onClose={() => setStep("storyboard")}
                                    onComposed={(media, title) => {
                                        const created: StudioExportedFilm = {
                                            id: `exp-${nanoid(8)}`,
                                            title,
                                            url: media.url,
                                            width: media.width,
                                            height: media.height,
                                            durationMs: media.durationMs,
                                            createdAt: Date.now(),
                                        };
                                        patchProject(project.id, (pr) => ({
                                            ...pr,
                                            exports: [created, ...pr.exports],
                                        }));
                                        setActiveExport(created);
                                    }}
                                />
                            </section>
                        </div>
                    )
                ) : null}
            </div>

            {/* ── 角色精修弹窗（对齐画布角色卡标准） ── */}
            <Modal
                title={null}
                open={Boolean(editingChar)}
                onCancel={() => {
                    // 关闭弹窗不再中断后台生成，支持切到其他角色并发定妆
                    setEditingCharId(null);
                }}
                closable={false}
                footer={null}
                width={880}
                centered
                destroyOnHidden
                transitionName=""
                maskTransitionName=""
                styles={{ container: { padding: 0, overflow: "hidden", borderRadius: 16 }, body: { padding: "16px 18px" } }}
            >
                {editingChar ? (
                    <div className="flex flex-col gap-3.5" style={{ color: p.text }}>
                        <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2.5">
                                <span className="text-[15px] font-semibold">{editingChar.profile.name || "角色设定"}</span>
                                <SettingsSegmented
                                    value={editingChar.profile.roleType}
                                    onChange={(v) => updateCharProfile(editingChar.id, { roleType: v as CanvasCharacterProfile["roleType"] })}
                                    items={[
                                        { key: "character", label: "角色" },
                                        { key: "scene", label: "场景" },
                                        { key: "prop", label: "道具" },
                                    ]}
                                />
                            </div>
                            <button type="button" aria-label="关闭" onClick={() => setEditingCharId(null)} className="flex size-7 cursor-pointer items-center justify-center rounded-lg hover:opacity-80" style={{ color: p.muted }}>
                                <X className="size-4" />
                            </button>
                        </div>

                        <div className="grid items-stretch gap-4 md:h-[min(572px,calc(100vh-124px))] md:grid-cols-[1.3fr_1fr]">
                            <div className="flex min-h-0 flex-col gap-2.5">
                                <div
                                    className="relative flex min-h-[260px] flex-1 items-center justify-center overflow-hidden rounded-[12px] p-3"
                                    style={{
                                        border: `1px solid ${p.divider}`,
                                        backgroundColor: isDark ? "#111216" : "#f4f4f6",
                                        backgroundImage: isDark
                                            ? "radial-gradient(circle at 50% 44%, rgba(255,255,255,0.065), transparent 68%)"
                                            : "radial-gradient(circle at 50% 44%, rgba(0,0,0,0.045), transparent 68%)",
                                    }}
                                >
                                    {editingSlotBusy || charUploading ? (
                                        <div className="flex flex-col items-center gap-2.5 text-xs" style={{ color: p.muted }}>
                                            <LoaderCircle className="size-6 animate-spin" />
                                            <span>{editingSlotBusy ? "正在生成…" : "上传中…"}</span>
                                            {editingSlotBusy && editingChar ? (
                                                <Button size="small" danger type="primary" autoInsertSpace={false} style={{ color: "#fff" }} onClick={() => cancelCharSlotJob(editingChar.id, activeCharSlot)}>
                                                    取消生成
                                                </Button>
                                            ) : null}
                                        </div>
                                    ) : editingSlotImg?.url ? (
                                        <img
                                            src={thumbnailUrl(editingSlotImg.url, editingSlotImg.storageKey)}
                                            alt=""
                                            onClick={() => {
                                                const items = getSlotDefs(editingChar.profile.roleType)
                                                    .map((d) => editingChar.profile.images?.find((i) => i.slot === d.slot))
                                                    .filter((i): i is NonNullable<typeof i> => Boolean(i?.url))
                                                    .map((i) => ({ src: i.url, alt: i.label }));
                                                const idx = items.findIndex((i) => i.src === editingSlotImg.url);
                                                if (items.length) setPreviewState({ items, current: idx >= 0 ? idx : 0 });
                                            }}
                                            className="h-auto max-h-full w-auto max-w-full cursor-zoom-in object-contain"
                                            style={{ borderRadius: 10, clipPath: "inset(0 round 10px)" }}
                                        />
                                    ) : (
                                        <div className="flex flex-col items-center gap-3 text-center" style={{ color: p.muted }}>
                                            <span className="grid size-16 place-items-center rounded-full" style={{ backgroundColor: subtleBtnBg }}>
                                                <User className="size-7 opacity-65" />
                                            </span>
                                            <div className="flex gap-2">
                                                <Button size="small" autoInsertSpace={false} icon={<Upload className="size-3" />} onClick={() => charFileRef.current?.click()}>
                                                    上传图片
                                                </Button>
                                                <Button size="small" autoInsertSpace={false} icon={<FolderOpen className="size-3" />} onClick={() => { setAssetPickerTarget(editingChar.id); setAssetPickerOpen(true); }}>
                                                    资产库
                                                </Button>
                                            </div>
                                        </div>
                                    )}
                                </div>

                                <div className="grid grid-cols-3 gap-2">
                                    {getSlotDefs(editingChar.profile.roleType).map((def) => {
                                        const img = editingChar.profile.images?.find((i) => i.slot === def.slot);
                                        const selected = activeCharSlot === def.slot;
                                        return (
                                            <button
                                                key={def.slot}
                                                type="button"
                                                onClick={() => setActiveCharSlot(def.slot)}
                                                className="relative flex h-16 cursor-pointer items-center justify-center border transition"
                                                style={{
                                                    borderRadius: 10,
                                                    overflow: "hidden",
                                                    clipPath: "inset(0 round 10px)",
                                                    borderColor: selected ? (isDark ? "rgba(255,255,255,0.55)" : "#171717") : p.divider,
                                                    backgroundColor: p.trackBg,
                                                }}
                                            >
                                                {img?.url ? (
                                                    <>
                                                        <img src={thumbnailUrl(img.url, img.storageKey)} alt={def.label} className="size-full object-cover object-top" style={{ borderRadius: 9 }} />
                                                        <span className="absolute inset-x-0 bottom-0 bg-black/60 py-px text-center text-[10px] font-medium text-white">{def.short}</span>
                                                    </>
                                                ) : (
                                                    <span className="text-[11px]" style={{ color: p.muted }}>{def.short}</span>
                                                )}
                                            </button>
                                        );
                                    })}
                                </div>
                            </div>

                            <div className="flex min-h-0 flex-col gap-2.5 overflow-y-auto pr-0.5">
                                <SettingsSection title="名称">
                                    <Input value={editingChar.profile.name} onChange={(e) => updateCharProfile(editingChar.id, { name: e.target.value })} />
                                </SettingsSection>
                                <SettingsSection title={editingChar.profile.roleType === "scene" ? "环境与光影特征" : editingChar.profile.roleType === "prop" ? "造型与材质特征" : "外观与服饰特征"}>
                                    <Input.TextArea
                                        rows={2}
                                        value={editingChar.profile.appearance}
                                        placeholder={
                                            editingChar.profile.roleType === "scene"
                                                ? "空间结构、建筑风格、时间光线与环境氛围…"
                                                : editingChar.profile.roleType === "prop"
                                                  ? "材质纹理、造型比例、配色与使用痕迹…"
                                                  : "年龄气质、五官发型、服装配色与材质…"
                                        }
                                        onChange={(e) => updateCharProfile(editingChar.id, { appearance: e.target.value })}
                                        style={{ resize: "none" }}
                                    />
                                </SettingsSection>
                                <SettingsSection title="禁用词">
                                    <div className="flex gap-1.5">
                                        <Input
                                            size="small"
                                            value={tagDraft}
                                            placeholder="输入后回车添加，如：不要眼镜"
                                            onChange={(e) => setTagDraft(e.target.value)}
                                            onPressEnter={() => {
                                                const v = tagDraft.trim();
                                                if (!v) return;
                                                const cur = editingChar.profile.avoidTags || [];
                                                if (!cur.includes(v)) updateCharProfile(editingChar.id, { avoidTags: [...cur, v] });
                                                setTagDraft("");
                                            }}
                                        />
                                        <Button
                                            size="small"
                                            autoInsertSpace={false}
                                            onClick={() => {
                                                const v = tagDraft.trim();
                                                if (!v) return;
                                                const cur = editingChar.profile.avoidTags || [];
                                                if (!cur.includes(v)) updateCharProfile(editingChar.id, { avoidTags: [...cur, v] });
                                                setTagDraft("");
                                            }}
                                        >
                                            添加
                                        </Button>
                                    </div>
                                    {(editingChar.profile.avoidTags || []).length > 0 ? (
                                        <div className="flex flex-wrap gap-1 pt-1">
                                            {(editingChar.profile.avoidTags || []).map((t) => (
                                                <span key={t} className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px]" style={{ backgroundColor: subtleBtnBg }}>
                                                    {t}
                                                    <button type="button" className="cursor-pointer opacity-60 hover:opacity-100" onClick={() => updateCharProfile(editingChar.id, { avoidTags: (editingChar.profile.avoidTags || []).filter((x) => x !== t) })}>×</button>
                                                </span>
                                            ))}
                                        </div>
                                    ) : null}
                                </SettingsSection>

                                {editingChar.profile.roleType === "character" ? (
                                <div className="space-y-2 rounded-[12px] p-3" style={{ backgroundColor: panelBg }}>
                                    <div className="flex items-center justify-between text-xs">
                                        <span className="inline-flex items-center gap-1.5" style={{ color: p.muted }}>
                                            <Mic className="size-3.5" />参考音色
                                        </span>
                                        <button type="button" onClick={() => charAudioRef.current?.click()} className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[7px] px-2 text-[11px] font-medium" style={{ backgroundColor: subtleBtnBg, color: p.text }}>
                                            <Upload className="size-3" />上传
                                        </button>
                                    </div>
                                    {editingChar.profile.voiceUrl ? (
                                        <audio controls src={editingChar.profile.voiceUrl} className="h-8 w-full" style={{ colorScheme: isDark ? "dark" : "light" }} />
                                    ) : null}
                                    <input
                                        type="text"
                                        value={editingChar.profile.voiceNote || ""}
                                        onChange={(e) => updateCharProfile(editingChar.id, { voiceNote: e.target.value })}
                                        placeholder="音色备注（如：温柔低沉女声）"
                                        className="h-8 w-full rounded-[8px] px-2.5 text-xs outline-none"
                                        style={{ backgroundColor: inputBg, color: p.text }}
                                    />
                                </div>
                                ) : null}

                                <div className="mt-auto flex flex-col gap-2.5 pt-1">
                                    {charResItems && charResItems.length > 0 ? (
                                        <SettingsSection title="分辨率">
                                            <SlidingTabs
                                                size="sm"
                                                fullWidth
                                                value={activeCharRes}
                                                onChange={(next) => {
                                                    setCharRes(next);
                                                    writeSmartToolPrefs("characterCard", { resolution: next });
                                                }}
                                                items={charResItems.map((i) => ({ key: i.value, label: i.label }))}
                                            />
                                        </SettingsSection>
                                    ) : null}
                                    <SettingsSection title="选择模型">
                                        <ModelPicker
                                            modelScope="builtin"
                                            plainLabel
                                            config={config}
                                            value={effectiveCharModel}
                                            onChange={(next) => {
                                                setCharModel(next);
                                                writeSmartToolPrefs("characterCard", { model: next });
                                            }}
                                            capability="image"
                                            onMissingConfig={() => openConfigDialog(true)}
                                            fullWidth
                                        />
                                    </SettingsSection>
                                    <div className="flex items-center justify-end gap-3 pt-1">
                                        {charPoints != null ? (
                                            <Tooltip title={`本次预计消耗 ${charPoints} 积分，可用 ${creditsBalance}`}>
                                                <span className="inline-flex items-center gap-1 text-xs font-medium tabular-nums opacity-75">
                                                    <CreditSymbol className="text-[12px] leading-none" />
                                                    {charPoints}
                                                </span>
                                            </Tooltip>
                                        ) : null}
                                        {editingSlotBusy ? (
                                            <Button danger type="primary" autoInsertSpace={false} style={{ color: "#fff" }} onClick={() => cancelCharSlotJob(editingChar.id, activeCharSlot)}>
                                                取消生成
                                            </Button>
                                        ) : (
                                            <Button type="primary" autoInsertSpace={false} onClick={() => void handleGenerateCharSlot()}>
                                                生成{getSlotDef(editingChar.profile.roleType, activeCharSlot).genLabel}
                                            </Button>
                                        )}
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                ) : null}
            </Modal>

            {/* ── 影院级成片预览弹窗（导出完成即刻弹出，零破坏时间线布局） ── */}
            <Modal
                title={null}
                open={Boolean(activeExport)}
                onCancel={() => setActiveExport(null)}
                closable={false}
                footer={null}
                width={900}
                centered
                destroyOnHidden
                zIndex={1380}
                styles={{
                    container: { padding: 0, overflow: "hidden", borderRadius: 16, backgroundColor: "#0c0c0f" },
                    body: { padding: 0 },
                }}
            >
                {activeExport ? (
                    <div className="flex flex-col text-white">
                        <div className="flex items-center justify-between gap-3 px-5 py-3.5">
                            <div className="flex min-w-0 items-center gap-2.5">
                                <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-emerald-500/20 px-2 text-[10.5px] font-medium text-emerald-400">
                                    导出完成
                                </span>
                                <span className="truncate text-[14px] font-semibold">{activeExport.title}</span>
                                <span className="shrink-0 font-mono text-[11px] text-white/50">
                                    {activeExport.width && activeExport.height ? `${activeExport.width}×${activeExport.height}` : ""}
                                    {activeExport.durationMs ? ` · ${(activeExport.durationMs / 1000).toFixed(1)}s` : ""}
                                </span>
                            </div>
                            <button
                                type="button"
                                aria-label="关闭"
                                onClick={() => setActiveExport(null)}
                                className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-lg text-white/65 transition hover:bg-white/10 hover:text-white"
                            >
                                <X className="size-4" />
                            </button>
                        </div>

                        <video
                            controls
                            autoPlay
                            playsInline
                            src={activeExport.url}
                            className="max-h-[68vh] w-full bg-black object-contain"
                            style={{ colorScheme: "dark" }}
                        />

                        <div className="flex items-center justify-between gap-3 px-5 py-3.5">
                            <button
                                type="button"
                                onClick={() => setActiveExport(null)}
                                className="h-8 cursor-pointer rounded-[8px] px-3 text-xs font-medium text-white/70 transition hover:bg-white/10 hover:text-white"
                            >
                                继续剪辑
                            </button>
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    onClick={() => saveExportToAssets(activeExport)}
                                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[8px] border border-white/15 px-3 text-xs font-medium text-white transition hover:bg-white/10"
                                >
                                    <FolderPlus className="size-3.5" />
                                    <span>存入资产</span>
                                </button>
                                <a
                                    href={activeExport.url}
                                    download={`${activeExport.title}.mp4`}
                                    className="inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-white px-4 text-xs font-semibold text-[#111] transition hover:opacity-90"
                                >
                                    <Download className="size-3.5" />
                                    <span>下载 MP4</span>
                                </a>
                            </div>
                        </div>
                    </div>
                ) : null}
            </Modal>

            {/* ── 右侧导出记录抽屉（不占时间线空间，随时回看历次版本） ── */}
            <Drawer
                title={`导出记录（${project?.exports.length || 0}）`}
                open={exportsDrawerOpen}
                onClose={() => setExportsDrawerOpen(false)}
                width={380}
                styles={{ body: { padding: "14px 16px" } }}
            >
                {project && project.exports.length > 0 ? (
                    <div className="flex flex-col gap-3">
                        {project.exports.map((ex, idx) => (
                            <div
                                key={ex.id}
                                className="overflow-hidden rounded-[12px] border"
                                style={{ borderColor: p.divider, backgroundColor: panelBg }}
                            >
                                <button
                                    type="button"
                                    onClick={() => {
                                        setExportsDrawerOpen(false);
                                        setActiveExport(ex);
                                    }}
                                    className="relative block aspect-video w-full cursor-pointer overflow-hidden bg-black"
                                >
                                    <video src={ex.url} muted playsInline className="size-full object-contain" />
                                    <span className="absolute left-2 top-2 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-white backdrop-blur-md">
                                        v{project.exports.length - idx}
                                    </span>
                                </button>
                                <div className="flex items-center justify-between gap-2 p-3">
                                    <div className="min-w-0">
                                        <div className="truncate text-xs font-semibold">{ex.title}</div>
                                        <div className="font-mono text-[10.5px]" style={{ color: p.faint }}>
                                            {ex.width && ex.height ? `${ex.width}×${ex.height}` : ""}
                                            {ex.durationMs ? ` · ${(ex.durationMs / 1000).toFixed(1)}s` : ""}
                                        </div>
                                    </div>
                                    <div className="flex shrink-0 items-center gap-1">
                                        <Tooltip title="存入我的资产">
                                            <button
                                                type="button"
                                                aria-label="存入我的资产"
                                                onClick={() => saveExportToAssets(ex)}
                                                className="grid size-7 cursor-pointer place-items-center rounded-[7px] transition hover:opacity-85"
                                                style={{ backgroundColor: subtleBtnBg, color: p.text }}
                                            >
                                                <FolderPlus className="size-3.5" />
                                            </button>
                                        </Tooltip>
                                        <a
                                            href={ex.url}
                                            download={`${ex.title}.mp4`}
                                            aria-label="下载"
                                            className="grid size-7 place-items-center rounded-[7px] transition hover:opacity-85"
                                            style={{ backgroundColor: subtleBtnBg, color: p.text }}
                                        >
                                            <Download className="size-3.5" />
                                        </a>
                                        <Popconfirm
                                            title="删除该导出记录？"
                                            okText="删除"
                                            cancelText="取消"
                                            okButtonProps={{ danger: true, type: "primary", autoInsertSpace: false, style: { color: "#ffffff" } }}
                                            cancelButtonProps={{ autoInsertSpace: false }}
                                            onConfirm={() => removeExport(ex.id)}
                                        >
                                            <button
                                                type="button"
                                                aria-label="删除"
                                                className="grid size-7 cursor-pointer place-items-center rounded-[7px] transition hover:text-red-500"
                                                style={{ backgroundColor: subtleBtnBg, color: p.muted }}
                                            >
                                                <Trash2 className="size-3.5" />
                                            </button>
                                        </Popconfirm>
                                    </div>
                                </div>
                            </div>
                        ))}
                    </div>
                ) : (
                    <div className="py-12 text-center text-xs" style={{ color: p.muted }}>
                        暂无导出记录
                    </div>
                )}
            </Drawer>

            {assetPickerOpen ? <AssetPickerModal open={assetPickerOpen} onInsert={handleAssetPicked} onClose={() => setAssetPickerOpen(false)} /> : null}

            {previewState ? (
                <Image.PreviewGroup
                    items={previewState.items}
                    preview={{
                        open: true,
                        current: previewState.current,
                        onOpenChange: (vis) => {
                            if (!vis) setPreviewState(null);
                        },
                        onChange: (idx) => setPreviewState((s) => (s ? { ...s, current: idx } : null)),
                        zIndex: 1400,
                    }}
                >
                    <span className="hidden" />
                </Image.PreviewGroup>
            ) : null}
        </div>
    );
}
