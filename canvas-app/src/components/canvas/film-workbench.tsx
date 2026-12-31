import { useEffect, useMemo, useReducer, useRef, useState, type ChangeEvent, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { Button, Input, InputNumber, Popconfirm, Popover, Select, Tooltip } from "antd";
import {
    ChevronLeft,
    ChevronRight,
    Clapperboard,
    Film,
    LayoutTemplate,
    MapPin,
    Mic,
    Pause,
    Play,
    Plus,
    Redo2,
    SkipBack,
    SkipForward,
    Sparkles,
    Subtitles,
    Trash2,
    Type,
    Undo2,
    Upload,
    User,
    Video,
    X,
} from "lucide-react";
import "./film-workbench.css";
import {
    DEFAULT_SUBTITLE_STYLE,
    FILM_TEMPLATES,
    MOTION_LABEL,
    TRANS_LABEL,
    TRANS_SYMBOL,
    emptyDoc,
    histReducer,
    newShot,
    normalizeDoc,
    pickCycleImage,
    uid,
    wrapSubtitle,
    type Entity,
    type FilmDoc,
    type FilmTemplate,
    type Motion,
    type Shot,
    type Transition,
} from "./film-workbench-model";
import { ModelPicker } from "@/components/model-picker";
import { SettingsOptionTile, SettingsSection, useSettingsPalette } from "@/components/settings-panel-primitives";
import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { exportTimelineToMp4InBrowser, supportsBrowserMp4Export } from "@/lib/film/browser-mp4-export";
import { useAuthModalStore } from "@/stores/use-auth-modal-store";
import type { AiConfig } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";

type Tab = "shots" | "characters" | "scenes";
export type StoryboardShot = { description: string; duration: number; motion: Motion; transition: Transition; subtitle: string };

const SUBTITLE_COLORS = ["#ffffff", "#000000", "#facc15", "#ef4444", "#f97316", "#22c55e", "#06b6d4", "#3b82f6", "#a855f7", "#ec4899"];

function subtitleShadow(radiusPx: number): string {
    if (!Number.isFinite(radiusPx) || radiusPx <= 0) return "none";
    const steps = 16;
    const list: string[] = [];
    for (let i = 0; i < steps; i += 1) {
        const a = (i / steps) * Math.PI * 2;
        list.push(`${(Math.cos(a) * radiusPx).toFixed(2)}px ${(Math.sin(a) * radiusPx).toFixed(2)}px 0 rgba(0,0,0,0.85)`);
    }
    return list.join(", ");
}

function placeholderThumb(label: string): string {
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='160' height='90'><rect width='160' height='90' fill='#1c1c1c'/><rect x='1' y='1' width='158' height='88' fill='none' stroke='#333'/><g fill='none' stroke='#555' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'><rect x='58' y='28' width='44' height='32' rx='3'/><circle cx='72' cy='40' r='4' fill='#555' stroke='none'/><path d='M60 54 l14-12 10 8 8-6 10 10'/></g><text x='80' y='78' font-family='sans-serif' font-size='11' fill='#777' text-anchor='middle'>${label}</text></svg>`;
    return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function isAuthErrorMessage(msg: string): boolean {
    return /鉴权失败|Authentication failed|401|未登录|登录.*失效|Unauthorized|token.*(失效|过期)/i.test(msg);
}

function buildKeyframePrompt(shot: Shot, doc: FilmDoc): string {
    const chars = shot.characterIds.map((id) => doc.characters.find((c) => c.id === id)?.name).filter(Boolean) as string[];
    const scene = doc.scenes.find((c) => c.id === shot.sceneId)?.name;
    const bits = [shot.description || "一个电影感画面"];
    if (chars.length) bits.push(`角色：${chars.join("、")}，保持角色外观一致`);
    if (scene) bits.push(`场景：${scene}`);
    bits.push("电影感构图，画面清晰，适合作为该镜头的关键帧");
    return bits.join("。");
}

function formatSec(sec: number): string {
    const safe = Math.max(0, sec);
    const m = Math.floor(safe / 60);
    const s = Math.floor(safe % 60);
    const d = Math.floor((safe - Math.floor(safe)) * 10);
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${d}`;
}

export function FilmWorkbench({
    open,
    onClose,
    projectId,
    config,
    sampleImages,
    onStoryboard,
    onGenerateKeyframe,
    onExportFilm,
    onGenerateVoice,
    onGenerateVideo,
    videoModels,
}: {
    open: boolean;
    onClose: () => void;
    projectId?: string;
    config?: AiConfig;
    sampleImages?: string[];
    onStoryboard?: (script: string) => Promise<StoryboardShot[]>;
    onGenerateKeyframe?: (req: { prompt: string; refs: Array<{ id: string; name: string; dataUrl: string }>; signal?: AbortSignal }) => Promise<{ url: string }>;
    onExportFilm?: (req: {
        shots: Array<{ thumb: string; seconds: number; motion: Motion; transition: Transition; subtitle: string }>;
        ratio: "16:9" | "9:16" | "1:1";
        subtitleStyle?: { size?: number; stroke?: number; color?: string; position?: "top" | "center" | "bottom" };
    }) => Promise<{ url: string; nodeId: string }>;
    onGenerateVoice?: (req: { text: string; refs: Array<{ id: string; name: string; url: string; storageKey?: string }>; signal?: AbortSignal }) => Promise<{ url: string; nodeId: string; durationMs: number }>;
    onGenerateVideo?: (req: { prompt: string; thumb: string; model: string; signal?: AbortSignal }) => Promise<{ url: string; nodeId: string; durationMs: number; model: string }>;
    videoModels?: string[];
}) {
    const p = useSettingsPalette();
    const isDark = useThemeStore((state) => state.theme) === "dark";

    const [hist, dispatch] = useReducer(histReducer, undefined, () => ({ past: [], present: emptyDoc(), future: [] }));
    const doc = hist.present;
    const docRef = useRef(doc);
    docRef.current = doc;

    const [selection, setSelection] = useState<{ kind: "shot" | "character" | "scene" | "none"; id: string }>({ kind: "none", id: "" });
    const [activeTab, setActiveTab] = useState<Tab>("shots");
    const [savedAt, setSavedAt] = useState<Date | null>(null);
    const [playhead, setPlayhead] = useState(0); // 0..1
    const [playing, setPlaying] = useState(false);
    const [dragId, setDragId] = useState<string | null>(null);

    const [sbOpen, setSbOpen] = useState(false);
    const [sbText, setSbText] = useState("");
    const [sbBusy, setSbBusy] = useState(false);
    const [sbError, setSbError] = useState("");

    const [kfStatus, setKfStatus] = useState<Record<string, "queued" | "running" | "error">>({});
    const [kfError, setKfError] = useState<Record<string, string>>({});
    const [queueRunning, setQueueRunning] = useState(false);
    const [queueDone, setQueueDone] = useState(0);
    const [queueTotal, setQueueTotal] = useState(0);
    const abortRef = useRef<AbortController | null>(null);
    const kfStartRef = useRef<Record<string, number>>({});
    const queueStartRef = useRef(0);

    const [nowTick, setNowTick] = useState(0);
    const [toast, setToast] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
    const [authNotice, setAuthNotice] = useState(false);

    const [exporting, setExporting] = useState(false);
    const [exportMode, setExportMode] = useState<"browser" | "server">(() => (supportsBrowserMp4Export() ? "browser" : "server"));
    const [exportPercent, setExportPercent] = useState<number>(0);
    const [exportUrl, setExportUrl] = useState("");
    const [exportNotice, setExportNotice] = useState("");
    const [exportDoneAt, setExportDoneAt] = useState<number | null>(null);
    const exportStartRef = useRef(0);
    const exportBlobUrlRef = useRef<string>("");

    const [templateOpen, setTemplateOpen] = useState(false);
    const [templatePending, setTemplatePending] = useState<FilmTemplate | null>(null);
    const [subtitleOpen, setSubtitleOpen] = useState(false);

    const stageRef = useRef<HTMLDivElement | null>(null);
    const [stageW, setStageW] = useState(0);

    const [voiceStatus, setVoiceStatus] = useState<Record<string, "queued" | "running" | "error">>({});
    const [voiceError, setVoiceError] = useState<Record<string, string>>({});
    const [voiceRunning, setVoiceRunning] = useState(false);
    const [voiceTotal, setVoiceTotal] = useState(0);
    const [voiceDone, setVoiceDone] = useState(0);
    const voiceAbortRef = useRef<AbortController | null>(null);
    const voiceStartRef = useRef<Record<string, number>>({});
    const [voiceQueueStart, setVoiceQueueStart] = useState(0);

    const audioFileRef = useRef<HTMLInputElement | null>(null);
    const voiceTargetRef = useRef<string>("");

    const [videoStatus, setVideoStatus] = useState<Record<string, "queued" | "running" | "error">>({});
    const [videoError, setVideoError] = useState<Record<string, string>>({});
    const [videoRunning, setVideoRunning] = useState(false);
    const [videoTotal, setVideoTotal] = useState(0);
    const [videoDone, setVideoDone] = useState(0);
    const videoAbortRef = useRef<AbortController | null>(null);
    const videoStartRef = useRef<Record<string, number>>({});
    const [videoQueueStart, setVideoQueueStart] = useState(0);
    const [videoModel, setVideoModel] = useState("");

    const videoLaneRef = useRef<HTMLDivElement | null>(null);
    const fileRef = useRef<HTMLInputElement | null>(null);
    const refTargetRef = useRef<{ kind: "shot" | "character" | "scene"; id: string } | null>(null);
    const storageKey = `filmWorkbench.draft.${projectId || "default"}`;

    const update = (fn: (d: FilmDoc) => FilmDoc, record = true) => dispatch(record ? { type: "set", doc: fn(doc) } : { type: "silent", fn });

    useEffect(() => {
        if (!open) return;
        try {
            const raw = localStorage.getItem(storageKey);
            dispatch({ type: "init", doc: raw ? normalizeDoc(JSON.parse(raw)) : emptyDoc() });
        } catch {
            dispatch({ type: "init", doc: emptyDoc() });
        }
        setSelection({ kind: "none", id: "" });
        setActiveTab("shots");
        setPlayhead(0);
        setPlaying(false);
    }, [open, storageKey]);

    useEffect(() => {
        if (!open) return;
        const t = setTimeout(() => {
            try {
                localStorage.setItem(storageKey, JSON.stringify(doc));
                setSavedAt(new Date());
            } catch {
                /* 忽略 */
            }
        }, 600);
        return () => clearTimeout(t);
    }, [doc, open, storageKey]);

    useEffect(() => {
        if (!queueRunning && !exporting && !voiceRunning && !videoRunning) return;
        const t = setInterval(() => setNowTick((n) => n + 1), 1000);
        return () => clearInterval(t);
    }, [queueRunning, exporting, voiceRunning, videoRunning]);

    useEffect(() => {
        if (!toast) return;
        const t = setTimeout(() => setToast(null), 3600);
        return () => clearTimeout(t);
    }, [toast]);

    useEffect(() => {
        if (!open) return;
        const el = stageRef.current;
        if (!el) return;
        const ro = new ResizeObserver(() => setStageW(el.clientWidth));
        ro.observe(el);
        setStageW(el.clientWidth);
        return () => ro.disconnect();
    }, [open, doc.ratio]);

    const totalSeconds = useMemo(() => doc.shots.reduce((s, x) => s + x.duration, 0), [doc.shots]);

    // 真实顺序播片引擎：点击播放按每镜时长驱动 playhead 连续走完
    useEffect(() => {
        if (!playing || !doc.shots.length || totalSeconds <= 0) return;
        const startWall = performance.now();
        const startHead = playhead >= 0.995 ? 0 : playhead;
        const timer = window.setInterval(() => {
            const elapsedSec = (performance.now() - startWall) / 1000;
            const next = startHead + elapsedSec / totalSeconds;
            if (next >= 1) {
                setPlayhead(0);
                setPlaying(false);
            } else {
                setPlayhead(next);
            }
        }, 50);
        return () => window.clearInterval(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [playing, totalSeconds, doc.shots.length]);

    const handleClose = () => {
        setPlaying(false);
        try {
            localStorage.setItem(storageKey, JSON.stringify(docRef.current));
        } catch {
            /* 忽略 */
        }
        onClose();
    };

    useEffect(() => {
        if (!open) return;
        const onKey = (e: KeyboardEvent) => {
            const el = e.target as HTMLElement | null;
            const tag = el?.tagName;
            if (tag === "INPUT" || tag === "TEXTAREA" || el?.isContentEditable) return;
            const mod = e.ctrlKey || e.metaKey;
            if (mod && e.key.toLowerCase() === "z") {
                e.preventDefault();
                dispatch({ type: e.shiftKey ? "redo" : "undo" });
            } else if (mod && e.key.toLowerCase() === "y") {
                e.preventDefault();
                dispatch({ type: "redo" });
            } else if (e.key === " ") {
                if (docRef.current.shots.length) {
                    e.preventDefault();
                    setPlaying((v) => !v);
                }
            } else if (e.key === "Escape") {
                handleClose();
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open]);

    const selectedShot = selection.kind === "shot" ? doc.shots.find((s) => s.id === selection.id) : undefined;
    const selectedChar = selection.kind === "character" ? doc.characters.find((c) => c.id === selection.id) : undefined;
    const selectedScene = selection.kind === "scene" ? doc.scenes.find((c) => c.id === selection.id) : undefined;

    const segStarts = useMemo(() => {
        const list: number[] = [];
        let acc = 0;
        for (const s of doc.shots) {
            list.push(acc);
            acc += s.duration;
        }
        return list;
    }, [doc.shots]);

    const playheadShotIndex = useMemo(() => {
        if (!doc.shots.length) return -1;
        const t = playhead * totalSeconds;
        for (let i = 0; i < doc.shots.length; i += 1) {
            if (t <= segStarts[i] + doc.shots[i].duration) return i;
        }
        return doc.shots.length - 1;
    }, [doc.shots, playhead, totalSeconds, segStarts]);

    const currentShot = playing ? doc.shots[playheadShotIndex] || doc.shots[0] : selectedShot || doc.shots[playheadShotIndex] || doc.shots[0];

    // ---------- 镜头操作 ----------
    const addShot = () => {
        const s = newShot(doc.shots.length + 1);
        update((d) => ({ ...d, shots: [...d.shots, s] }));
        setSelection({ kind: "shot", id: s.id });
        setActiveTab("shots");
    };
    const patchShot = (id: string, patch: Partial<Shot>) => update((d) => ({ ...d, shots: d.shots.map((s) => (s.id === id ? { ...s, ...patch } : s)) }));
    const deleteShot = (id: string) => {
        update((d) => ({ ...d, shots: d.shots.filter((s) => s.id !== id) }));
        if (selection.kind === "shot" && selection.id === id) setSelection({ kind: "none", id: "" });
    };
    const moveShot = (fromId: string, toId: string) => {
        if (fromId === toId) return;
        update((d) => {
            const arr = [...d.shots];
            const from = arr.findIndex((s) => s.id === fromId);
            const to = arr.findIndex((s) => s.id === toId);
            if (from < 0 || to < 0) return d;
            const [m] = arr.splice(from, 1);
            arr.splice(to, 0, m);
            return { ...d, shots: arr };
        });
    };
    const shiftShot = (id: string, dir: -1 | 1) => {
        update((d) => {
            const idx = d.shots.findIndex((s) => s.id === id);
            const target = idx + dir;
            if (idx < 0 || target < 0 || target >= d.shots.length) return d;
            const arr = [...d.shots];
            const [m] = arr.splice(idx, 1);
            arr.splice(target, 0, m);
            return { ...d, shots: arr };
        });
    };
    const jumpToShot = (idx: number) => {
        if (!doc.shots[idx] || totalSeconds <= 0) return;
        setSelection({ kind: "shot", id: doc.shots[idx].id });
        setPlayhead(Math.min(0.999, Math.max(0, segStarts[idx] / totalSeconds)));
    };
    const startResize = (e: ReactPointerEvent, id: string) => {
        e.preventDefault();
        e.stopPropagation();
        const lane = videoLaneRef.current;
        if (!lane) return;
        const total = doc.shots.reduce((s, x) => s + x.duration, 0) || 1;
        const pxPerSec = lane.clientWidth / total;
        const startDur = doc.shots.find((s) => s.id === id)?.duration ?? 3;
        const startX = e.clientX;
        dispatch({ type: "checkpoint" });
        const move = (ev: PointerEvent) => {
            const raw = startDur + (ev.clientX - startX) / pxPerSec;
            const dur = Math.round(Math.min(15, Math.max(1, raw)) * 10) / 10;
            dispatch({ type: "silent", fn: (cur) => ({ ...cur, shots: cur.shots.map((s) => (s.id === id ? { ...s, duration: dur } : s)) }) });
        };
        const up = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", up);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
    };

    // ---------- 角色 / 场景 ----------
    const addEntity = (kind: "character" | "scene") => {
        const e: Entity = { id: uid(kind === "character" ? "char" : "scene"), name: kind === "character" ? "新角色" : "新场景", description: "" };
        if (kind === "character") {
            update((d) => ({ ...d, characters: [...d.characters, e] }));
            setSelection({ kind: "character", id: e.id });
            setActiveTab("characters");
        } else {
            update((d) => ({ ...d, scenes: [...d.scenes, e] }));
            setSelection({ kind: "scene", id: e.id });
            setActiveTab("scenes");
        }
    };
    const patchEntity = (kind: "character" | "scene", id: string, patch: Partial<Entity>) => {
        if (kind === "character") update((d) => ({ ...d, characters: d.characters.map((c) => (c.id === id ? { ...c, ...patch } : c)) }));
        else update((d) => ({ ...d, scenes: d.scenes.map((c) => (c.id === id ? { ...c, ...patch } : c)) }));
    };
    const deleteEntity = (kind: "character" | "scene", id: string) => {
        if (kind === "character") update((d) => ({ ...d, characters: d.characters.filter((c) => c.id !== id), shots: d.shots.map((s) => ({ ...s, characterIds: s.characterIds.filter((x) => x !== id) })) }));
        else update((d) => ({ ...d, scenes: d.scenes.filter((c) => c.id !== id), shots: d.shots.map((s) => (s.sceneId === id ? { ...s, sceneId: "" } : s)) }));
        setSelection({ kind: "none", id: "" });
    };
    const pickRef = (kind: "character" | "scene", id: string) => {
        refTargetRef.current = { kind, id };
        fileRef.current?.click();
    };
    const pickShotThumb = (id: string) => {
        refTargetRef.current = { kind: "shot", id };
        fileRef.current?.click();
    };
    const onRefFile = (e: ChangeEvent<HTMLInputElement>) => {
        const f = e.target.files?.[0];
        const target = refTargetRef.current;
        if (f && target) {
            const reader = new FileReader();
            reader.onload = () => {
                const url = String(reader.result || "");
                if (target.kind === "shot") {
                    update((d) => ({ ...d, shots: d.shots.map((s) => (s.id === target.id ? { ...s, thumb: url } : s)) }));
                } else {
                    patchEntity(target.kind, target.id, { ref: url });
                }
            };
            reader.readAsDataURL(f);
        }
        e.target.value = "";
    };

    const loadSample = () => {
        const c1: Entity = { id: uid("char"), name: "林夏", description: "齐肩黑短发，鼠尾草绿衬衫" };
        const sc1: Entity = { id: uid("scene"), name: "海滨木栈道", description: "夕阳暖调逆光" };
        const imgs = (sampleImages || []).filter(Boolean);
        const thumbFor = (n: number) => pickCycleImage(imgs, n) || placeholderThumb(`镜头${n}`);
        const mk = (n: number, desc: string, sub: string): Shot => ({
            id: uid("shot"),
            description: desc,
            duration: 3,
            motion: n % 2 ? "in" : "left",
            transition: "fade",
            characterIds: [c1.id],
            sceneId: sc1.id,
            subtitle: sub,
            thumb: thumbFor(n),
        });
        const shots = [mk(1, "夕阳海边远景，海面泛金光", "今天天气真好，我们一起去看日落。"), mk(2, "木栈道缓步前行", ""), mk(3, "近景回头微笑，海风轻拂", "和你一起刚刚好。")];
        dispatch({ type: "init", doc: { projectName: "示例 · 海边夕阳", ratio: "16:9", shots, characters: [c1], scenes: [sc1], subtitleStyle: { ...DEFAULT_SUBTITLE_STYLE } } });
        setSelection({ kind: "shot", id: shots[0].id });
        setActiveTab("shots");
    };

    const applyTemplate = (tpl: FilmTemplate) => {
        const shots = Array.from({ length: tpl.shotCount }).map((_, i) => ({ ...newShot(i + 1), duration: tpl.duration, motion: tpl.motion, transition: tpl.transition }));
        update((d) => ({ ...d, ratio: tpl.ratio, shots, subtitleStyle: { ...tpl.subtitleStyle } }));
        setTemplatePending(null);
        setTemplateOpen(false);
        setSelection({ kind: "none", id: "" });
        setActiveTab("shots");
        setToast({ text: `已套用模板「${tpl.name}」`, tone: "ok" });
    };
    const patchSubtitleStyle = (patch: Partial<FilmDoc["subtitleStyle"]>) => update((d) => ({ ...d, subtitleStyle: { ...d.subtitleStyle, ...patch } }));

    // ---------- 剧本拆镜 ----------
    const runStoryboard = async () => {
        if (!onStoryboard || !sbText.trim() || sbBusy) return;
        setSbBusy(true);
        setSbError("");
        try {
            const list = await onStoryboard(sbText.trim());
            if (!list.length) throw new Error("模型未返回镜头");
            const created = list.slice(0, 12).map((r) => ({ ...newShot(1), description: r.description, duration: r.duration, motion: r.motion, transition: r.transition, subtitle: r.subtitle }));
            update((d) => ({ ...d, shots: [...d.shots, ...created] }));
            setSbText("");
            setSbOpen(false);
            setSelection({ kind: "shot", id: created[0].id });
            setActiveTab("shots");
        } catch (e) {
            setSbError(e instanceof Error ? e.message : String(e));
        } finally {
            setSbBusy(false);
        }
    };

    // ---------- 关键帧队列 ----------
    const buildRefs = (s: Shot, d: FilmDoc): Array<{ id: string; name: string; dataUrl: string }> => {
        const refs: Array<{ id: string; name: string; dataUrl: string }> = [];
        for (const id of s.characterIds) {
            const c = d.characters.find((x) => x.id === id);
            if (c?.ref) refs.push({ id: c.id, name: c.name || "角色", dataUrl: c.ref });
        }
        const sc = d.scenes.find((x) => x.id === s.sceneId);
        if (sc?.ref) refs.push({ id: sc.id, name: sc.name || "场景", dataUrl: sc.ref });
        return refs;
    };

    const runQueue = async (ids: string[]) => {
        if (!onGenerateKeyframe || queueRunning || !ids.length) return;
        const controller = new AbortController();
        abortRef.current = controller;
        queueStartRef.current = Date.now();
        kfStartRef.current = {};
        setQueueRunning(true);
        setQueueTotal(ids.length);
        setQueueDone(0);
        setKfStatus((m) => { const n = { ...m }; ids.forEach((id) => { n[id] = "queued"; }); return n; });
        let done = 0;
        let failed = 0;
        for (const id of ids) {
            if (controller.signal.aborted) { setKfStatus((m) => { const n = { ...m }; delete n[id]; return n; }); continue; }
            kfStartRef.current[id] = Date.now();
            setKfStatus((m) => ({ ...m, [id]: "running" }));
            setKfError((m) => ({ ...m, [id]: "" }));
            try {
                const shot = docRef.current.shots.find((s) => s.id === id);
                if (!shot) { setKfStatus((m) => { const n = { ...m }; delete n[id]; return n; }); delete kfStartRef.current[id]; continue; }
                const { url } = await onGenerateKeyframe({ prompt: buildKeyframePrompt(shot, docRef.current), refs: buildRefs(shot, docRef.current), signal: controller.signal });
                dispatch({ type: "silent", fn: (cur) => ({ ...cur, shots: cur.shots.map((s) => (s.id === id ? { ...s, thumb: url } : s)) }) });
                setKfStatus((m) => { const n = { ...m }; delete n[id]; return n; });
                delete kfStartRef.current[id];
                done += 1;
                setQueueDone(done);
            } catch (e) {
                delete kfStartRef.current[id];
                const msg = e instanceof Error ? e.message : String(e);
                if (controller.signal.aborted) { setKfStatus((m) => { const n = { ...m }; delete n[id]; return n; }); break; }
                setKfStatus((m) => ({ ...m, [id]: "error" }));
                setKfError((m) => ({ ...m, [id]: msg }));
                failed += 1;
                if (isAuthErrorMessage(msg)) { setAuthNotice(true); break; }
            }
        }
        setKfStatus((m) => { const n = { ...m }; for (const k of Object.keys(n)) if (n[k] === "queued") delete n[k]; return n; });
        setQueueRunning(false);
        abortRef.current = null;
        if (controller.signal.aborted) setToast({ text: "已取消生成", tone: "bad" });
        else if (failed === 0) setToast({ text: ids.length === 1 ? "关键帧已生成" : `全部完成 ${done}/${ids.length}`, tone: "ok" });
        else setToast({ text: `完成 ${done}/${ids.length}，${failed} 个失败`, tone: "bad" });
    };

    // ---------- 配音队列 ----------
    const pickVoiceRef = (charId: string) => { voiceTargetRef.current = charId; audioFileRef.current?.click(); };
    const onVoiceFile = (e: ChangeEvent<HTMLInputElement>) => {
        const f = e.target.files?.[0];
        const id = voiceTargetRef.current;
        if (f && id) {
            const reader = new FileReader();
            reader.onload = () => {
                const url = String(reader.result || "");
                update((d) => ({ ...d, characters: d.characters.map((c) => (c.id === id ? { ...c, voiceRef: url } : c)) }));
            };
            reader.readAsDataURL(f);
        }
        e.target.value = "";
    };
    const buildVoiceRefs = (s: Shot, d: FilmDoc) => {
        const refs: Array<{ id: string; name: string; url: string; storageKey?: string }> = [];
        for (const id of s.characterIds) {
            const c = d.characters.find((x) => x.id === id);
            if (c?.voiceRef) {
                const m = /\/api\/fs\/raw\/([^?\s]+)/.exec(c.voiceRef);
                refs.push({ id: c.id, name: `${c.name || "角色"}.wav`, url: c.voiceRef, storageKey: m ? `audio:${decodeURIComponent(m[1])}` : undefined });
            }
        }
        return refs;
    };
    const runVoiceQueue = async (ids: string[]) => {
        if (!onGenerateVoice || voiceRunning || !ids.length) return;
        const controller = new AbortController();
        voiceAbortRef.current = controller;
        setVoiceQueueStart(Date.now());
        voiceStartRef.current = {};
        setVoiceRunning(true);
        setVoiceTotal(ids.length);
        setVoiceDone(0);
        setVoiceStatus((m) => { const n = { ...m }; ids.forEach((id) => { n[id] = "queued"; }); return n; });
        let done = 0;
        let failed = 0;
        for (const id of ids) {
            if (controller.signal.aborted) { setVoiceStatus((m) => { const n = { ...m }; delete n[id]; return n; }); continue; }
            voiceStartRef.current[id] = Date.now();
            setVoiceStatus((m) => ({ ...m, [id]: "running" }));
            setVoiceError((m) => ({ ...m, [id]: "" }));
            try {
                const shot = docRef.current.shots.find((s) => s.id === id);
                if (!shot) { delete voiceStartRef.current[id]; setVoiceStatus((m) => { const n = { ...m }; delete n[id]; return n; }); continue; }
                const text = (shot.subtitle || "").trim();
                if (!text) throw new Error("请先填写台词/字幕");
                const refs = buildVoiceRefs(shot, docRef.current);
                if (!refs.length) throw new Error("引用角色未上传音色参考音");
                const res = await onGenerateVoice({ text, refs, signal: controller.signal });
                dispatch({ type: "silent", fn: (cur) => ({ ...cur, shots: cur.shots.map((s) => (s.id === id ? { ...s, voiceUrl: res.url, voiceMs: res.durationMs || 0 } : s)) }) });
                setVoiceStatus((m) => { const n = { ...m }; delete n[id]; return n; });
                delete voiceStartRef.current[id];
                done += 1;
                setVoiceDone(done);
            } catch (e) {
                delete voiceStartRef.current[id];
                if (controller.signal.aborted) { setVoiceStatus((m) => { const n = { ...m }; delete n[id]; return n; }); break; }
                const msg = e instanceof Error ? e.message : String(e);
                setVoiceStatus((m) => ({ ...m, [id]: "error" }));
                setVoiceError((m) => ({ ...m, [id]: msg }));
                failed += 1;
                if (isAuthErrorMessage(msg)) { setAuthNotice(true); break; }
            }
        }
        setVoiceStatus((m) => { const n = { ...m }; for (const k of Object.keys(n)) if (n[k] === "queued") delete n[k]; return n; });
        setVoiceRunning(false);
        voiceAbortRef.current = null;
        if (controller.signal.aborted) setToast({ text: "已取消配音", tone: "bad" });
        else if (failed === 0) setToast({ text: ids.length === 1 ? "配音已生成" : `配音完成 ${done}/${ids.length}`, tone: "ok" });
        else setToast({ text: `配音完成 ${done}/${ids.length}，${failed} 个失败`, tone: "bad" });
    };

    // ---------- 视频队列 ----------
    const runVideoQueue = async (ids: string[]) => {
        if (!onGenerateVideo || videoRunning || !ids.length) return;
        const controller = new AbortController();
        videoAbortRef.current = controller;
        setVideoQueueStart(Date.now());
        videoStartRef.current = {};
        setVideoRunning(true);
        setVideoTotal(ids.length);
        setVideoDone(0);
        setVideoStatus((m) => { const n = { ...m }; ids.forEach((id) => { n[id] = "queued"; }); return n; });
        let done = 0;
        let failed = 0;
        for (const id of ids) {
            if (controller.signal.aborted) { setVideoStatus((m) => { const n = { ...m }; delete n[id]; return n; }); continue; }
            videoStartRef.current[id] = Date.now();
            setVideoStatus((m) => ({ ...m, [id]: "running" }));
            setVideoError((m) => ({ ...m, [id]: "" }));
            try {
                const shot = docRef.current.shots.find((s) => s.id === id);
                if (!shot) { delete videoStartRef.current[id]; setVideoStatus((m) => { const n = { ...m }; delete n[id]; return n; }); continue; }
                if (!shot.thumb || shot.thumb.startsWith("data:image/svg+xml")) throw new Error("该镜缺少关键帧图");
                const model = shot.videoModel || videoModel || (videoModels && videoModels[0]) || "";
                if (!model) throw new Error("未选择视频模型");
                const res = await onGenerateVideo({ prompt: shot.description || "自然轻微运动", thumb: shot.thumb, model, signal: controller.signal });
                dispatch({ type: "silent", fn: (cur) => ({ ...cur, shots: cur.shots.map((s) => (s.id === id ? { ...s, videoUrl: res.url, videoMs: res.durationMs || 0, videoModel: res.model || model } : s)) }) });
                setVideoStatus((m) => { const n = { ...m }; delete n[id]; return n; });
                delete videoStartRef.current[id];
                done += 1;
                setVideoDone(done);
            } catch (e) {
                delete videoStartRef.current[id];
                if (controller.signal.aborted) { setVideoStatus((m) => { const n = { ...m }; delete n[id]; return n; }); break; }
                const msg = e instanceof Error ? e.message : String(e);
                setVideoStatus((m) => ({ ...m, [id]: "error" }));
                setVideoError((m) => ({ ...m, [id]: msg }));
                failed += 1;
                if (isAuthErrorMessage(msg)) { setAuthNotice(true); break; }
            }
        }
        setVideoStatus((m) => { const n = { ...m }; for (const k of Object.keys(n)) if (n[k] === "queued") delete n[k]; return n; });
        setVideoRunning(false);
        videoAbortRef.current = null;
        if (controller.signal.aborted) setToast({ text: "已停止等待视频", tone: "bad" });
        else if (failed === 0) setToast({ text: ids.length === 1 ? "视频已生成" : `视频完成 ${done}/${ids.length}`, tone: "ok" });
        else setToast({ text: `视频完成 ${done}/${ids.length}，${failed} 个失败`, tone: "bad" });
    };

    // ---------- 导出成片 ----------
    const doExport = async () => {
        if (exporting || !doc.shots.length) return;
        const bad = doc.shots.find((s) => !s.thumb || s.thumb.startsWith("data:image/svg+xml"));
        if (bad) {
            setExportNotice("请先为每个镜头准备真实画面");
            return;
        }
        setExportNotice("");
        setExportDoneAt(null);
        setExportPercent(0);
        if (exportBlobUrlRef.current) {
            URL.revokeObjectURL(exportBlobUrlRef.current);
            exportBlobUrlRef.current = "";
        }
        setExportUrl("");
        exportStartRef.current = Date.now();
        setExporting(true);
        try {
            const shots = doc.shots.map((s) => ({
                thumb: s.thumb as string,
                seconds: s.duration,
                motion: s.motion,
                transition: s.transition,
                subtitle: wrapSubtitle(s.subtitle, doc.subtitleStyle.maxChars),
            }));
            if (exportMode === "browser" && supportsBrowserMp4Export()) {
                const { blob } = await exportTimelineToMp4InBrowser({
                    shots,
                    ratio: doc.ratio,
                    subtitleStyle: doc.subtitleStyle,
                    onProgress: (percent) => setExportPercent(percent),
                });
                const blobUrl = URL.createObjectURL(blob);
                exportBlobUrlRef.current = blobUrl;
                setExportUrl(blobUrl);
                setExportDoneAt(Date.now());
                setToast({ text: "浏览器 MP4 已生成", tone: "ok" });
            } else {
                if (!onExportFilm) throw new Error("服务端导出未接入");
                const { url } = await onExportFilm({ shots, ratio: doc.ratio, subtitleStyle: doc.subtitleStyle });
                setExportUrl(url);
                setExportDoneAt(Date.now());
                setToast({ text: "成片已导出并加入画布", tone: "ok" });
            }
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            if (isAuthErrorMessage(msg)) setAuthNotice(true);
            setExportNotice(msg || "导出失败");
        } finally {
            setExporting(false);
        }
    };

    if (!open) return null;

    const stageRatio = doc.ratio === "9:16" ? "9 / 16" : doc.ratio === "1:1" ? "1 / 1" : "16 / 9";
    const niceStep = (total: number): number => {
        if (!(total > 0)) return 1;
        const target = total / 8;
        for (const c of [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300]) if (c >= target) return c;
        return 300;
    };
    const tickStep = niceStep(totalSeconds);
    const ticks = Math.max(1, Math.ceil(totalSeconds / tickStep)) + 1;
    const hasSelection = selection.kind !== "none";
    const canUndo = hist.past.length > 0;
    const canRedo = hist.future.length > 0;
    const savedLabel = savedAt ? `已保存 ${savedAt.toLocaleTimeString("zh-CN", { hour12: false })}` : "草稿";

    const elapsedOf = (id: string) => { void nowTick; const t = kfStartRef.current[id]; return t ? Math.max(0, Math.floor((Date.now() - t) / 1000)) : 0; };
    const queueElapsed = queueRunning ? Math.max(0, Math.floor((Date.now() - queueStartRef.current) / 1000)) : 0;
    const exportElapsed = exporting ? Math.max(0, Math.floor((Date.now() - exportStartRef.current) / 1000)) : 0;
    const voiceElapsedOf = (id: string) => { void nowTick; const t = voiceStartRef.current[id]; return t ? Math.max(0, Math.floor((Date.now() - t) / 1000)) : 0; };
    const voiceQueueElapsed = voiceRunning ? Math.max(0, Math.floor((Date.now() - voiceQueueStart) / 1000)) : 0;
    const videoElapsedOf = (id: string) => { void nowTick; const t = videoStartRef.current[id]; return t ? Math.max(0, Math.floor((Date.now() - t) / 1000)) : 0; };
    const videoQueueElapsed = videoRunning ? Math.max(0, Math.floor((Date.now() - videoQueueStart) / 1000)) : 0;

    const outputW = doc.ratio === "9:16" ? 720 : doc.ratio === "1:1" ? 960 : 1280;
    const subScale = stageW ? stageW / outputW : 0.36;
    const sstyle = doc.subtitleStyle;
    const subPreviewPx = Math.max(9, Math.round(sstyle.size * subScale));
    const subStrokePx = Math.max(0.5, sstyle.stroke * subScale);
    const subPosStyle: CSSProperties =
        sstyle.position === "top"
            ? { top: "7%", bottom: "auto" }
            : sstyle.position === "center"
              ? { top: "50%", bottom: "auto", transform: "translate(-50%,-50%)" }
              : { top: "auto", bottom: "7%" };

    const activeQueueInfo = queueRunning
        ? { label: `关键帧 ${queueDone}/${queueTotal} · ${queueElapsed}s`, pct: Math.round((queueDone / Math.max(1, queueTotal)) * 100), onStop: () => abortRef.current?.abort(), stopLabel: "取消" }
        : voiceRunning
          ? { label: `配音 ${voiceDone}/${voiceTotal} · ${voiceQueueElapsed}s`, pct: Math.round((voiceDone / Math.max(1, voiceTotal)) * 100), onStop: () => voiceAbortRef.current?.abort(), stopLabel: "取消" }
          : videoRunning
            ? { label: `视频 ${videoDone}/${videoTotal} · ${videoQueueElapsed}s`, pct: Math.round((videoDone / Math.max(1, videoTotal)) * 100), onStop: () => videoAbortRef.current?.abort(), stopLabel: "停止等待" }
            : null;

    const templateContent = (
        <div className="w-[288px] space-y-2 p-0.5" style={{ color: p.text }}>
            {templatePending ? (
                <div className="space-y-2.5 text-xs">
                    <div>套用「{templatePending.name}」会替换当前 {doc.shots.length} 个镜头，确定？</div>
                    <div className="flex justify-end gap-2">
                        <Button size="small" autoInsertSpace={false} onClick={() => setTemplatePending(null)}>取消</Button>
                        <Button size="small" type="primary" autoInsertSpace={false} onClick={() => applyTemplate(templatePending)}>套用</Button>
                    </div>
                </div>
            ) : (
                FILM_TEMPLATES.map((tpl) => (
                    <button
                        key={tpl.id}
                        type="button"
                        onClick={() => setTemplatePending(tpl)}
                        className="w-full cursor-pointer rounded-[9px] px-3 py-2 text-left text-xs transition hover:opacity-90"
                        style={{ backgroundColor: p.trackBg, color: p.text }}
                    >
                        <div className="font-semibold">{tpl.name}</div>
                        <div className="mt-0.5 text-[11px]" style={{ color: p.muted }}>
                            {tpl.shotCount} 镜 · {tpl.ratio} · 每镜 {tpl.duration}s · {TRANS_LABEL[tpl.transition]}
                        </div>
                    </button>
                ))
            )}
        </div>
    );

    const subtitleContent = (
        <div className="w-[264px] space-y-3 p-0.5" style={{ color: p.text }}>
            <div className="grid grid-cols-3 gap-2">
                <SettingsSection title="字号">
                    <InputNumber size="small" className="w-full" min={10} max={120} value={sstyle.size} onChange={(v) => patchSubtitleStyle({ size: Number(v) || 34 })} />
                </SettingsSection>
                <SettingsSection title="描边">
                    <InputNumber size="small" className="w-full" min={0} max={20} value={sstyle.stroke} onChange={(v) => patchSubtitleStyle({ stroke: Number(v) ?? 0 })} />
                </SettingsSection>
                <SettingsSection title="行字数">
                    <InputNumber size="small" className="w-full" min={6} max={40} value={sstyle.maxChars} onChange={(v) => patchSubtitleStyle({ maxChars: Number(v) || 16 })} />
                </SettingsSection>
            </div>
            <SettingsSection title="颜色">
                <div className="flex flex-wrap gap-1.5">
                    {SUBTITLE_COLORS.map((c) => (
                        <button
                            key={c}
                            type="button"
                            aria-label={c}
                            onClick={() => patchSubtitleStyle({ color: c })}
                            className="size-5 cursor-pointer rounded-[5px] border transition"
                            style={{
                                backgroundColor: c,
                                borderColor: sstyle.color.toLowerCase() === c ? p.text : p.divider,
                                outline: sstyle.color.toLowerCase() === c ? `2px solid ${p.text}` : undefined,
                                outlineOffset: 1,
                            }}
                        />
                    ))}
                </div>
            </SettingsSection>
            <SettingsSection title="位置">
                <SlidingTabs
                    size="sm"
                    fullWidth
                    value={sstyle.position}
                    onChange={(v) => patchSubtitleStyle({ position: v as "top" | "center" | "bottom" })}
                    items={[
                        { key: "top", label: "顶部" },
                        { key: "center", label: "居中" },
                        { key: "bottom", label: "底部" },
                    ]}
                />
            </SettingsSection>
        </div>
    );

    const previewShotIdx = currentShot ? doc.shots.indexOf(currentShot) : -1;

    return (
        <div className={`fw-overlay ${isDark ? "is-dark" : "is-light"}`} role="dialog" aria-label="成片工作台">
            {/* ── 顶栏 ── */}
            <header className="fw-top">
                <div className="fw-top-left">
                    <span className="fw-brand-icon"><Clapperboard size={15} /></span>
                    <input className="fw-projname" value={doc.projectName} onChange={(e) => update((d) => ({ ...d, projectName: e.target.value }))} spellCheck={false} />
                    <span className="fw-saved">{savedLabel}</span>
                </div>

                <div className="fw-top-center">
                    <SlidingTabs
                        size="sm"
                        value={doc.ratio}
                        onChange={(r) => update((d) => ({ ...d, ratio: r as "16:9" | "9:16" | "1:1" }))}
                        items={[
                            { key: "16:9", label: "16:9" },
                            { key: "9:16", label: "9:16" },
                            { key: "1:1", label: "1:1" },
                        ]}
                    />
                </div>

                <div className="fw-top-right">
                    <button className="fw-icon-btn" title="撤销 (Ctrl+Z)" disabled={!canUndo} onClick={() => dispatch({ type: "undo" })}><Undo2 size={15} /></button>
                    <button className="fw-icon-btn" title="重做 (Ctrl+Shift+Z)" disabled={!canRedo} onClick={() => dispatch({ type: "redo" })}><Redo2 size={15} /></button>
                    <div className="fw-sep" />
                    <Popover trigger="click" placement="bottomRight" open={templateOpen} onOpenChange={(v) => { setTemplateOpen(v); if (!v) setTemplatePending(null); }} content={templateContent} zIndex={1260}>
                        <button className="fw-top-btn"><LayoutTemplate size={13} />模板</button>
                    </Popover>
                    <Popover trigger="click" placement="bottomRight" open={subtitleOpen} onOpenChange={setSubtitleOpen} content={subtitleContent} zIndex={1260}>
                        <button className="fw-top-btn"><Subtitles size={13} />字幕</button>
                    </Popover>
                    <div className="fw-sep" />
                    <button className="fw-icon-btn" title="关闭 (Esc)" onClick={handleClose}><X size={16} /></button>
                </div>
            </header>

            {/* ── 三栏主体 ── */}
            <div className={`fw-body${hasSelection ? "" : " no-right"}`}>
                {/* 左栏 */}
                <aside className="fw-col left">
                    <div className="fw-left-head">
                        <SlidingTabs<Tab>
                            size="sm"
                            fullWidth
                            value={activeTab}
                            onChange={(t) => { setActiveTab(t); setSelection({ kind: "none", id: "" }); }}
                            items={[
                                { key: "shots", label: `镜头 ${doc.shots.length}` },
                                { key: "characters", label: `角色 ${doc.characters.length}` },
                                { key: "scenes", label: `场景 ${doc.scenes.length}` },
                            ]}
                        />
                    </div>

                    {activeTab === "shots" ? (
                        <div className="fw-batch-strip">
                            <div className="fw-batch-row">
                                {onStoryboard ? (
                                    <button className="fw-chip-btn" onClick={() => setSbOpen((v) => !v)}>
                                        <Sparkles size={12} />拆镜
                                    </button>
                                ) : null}
                                {onGenerateKeyframe && doc.shots.length ? (
                                    <button className="fw-chip-btn" disabled={queueRunning} onClick={() => void runQueue(doc.shots.map((s) => s.id))}>
                                        关键帧
                                    </button>
                                ) : null}
                                {onGenerateVoice && doc.shots.length ? (
                                    <button className="fw-chip-btn" disabled={voiceRunning} onClick={() => void runVoiceQueue(doc.shots.map((s) => s.id))}>
                                        <Mic size={11} />配音
                                    </button>
                                ) : null}
                                {onGenerateVideo && doc.shots.length ? (
                                    <button className="fw-chip-btn" disabled={videoRunning} onClick={() => void runVideoQueue(doc.shots.map((s) => s.id))}>
                                        <Video size={11} />视频
                                    </button>
                                ) : null}
                            </div>

                            {activeQueueInfo ? (
                                <div className="fw-queue-mini">
                                    <div className="fw-queue-progress"><span style={{ width: `${activeQueueInfo.pct}%` }} /></div>
                                    <div className="fw-queue-meta">
                                        <span>{activeQueueInfo.label}</span>
                                        <button type="button" onClick={activeQueueInfo.onStop} className="cursor-pointer border-0 bg-transparent text-[10.5px] font-medium text-[#ef4444]">
                                            {activeQueueInfo.stopLabel}
                                        </button>
                                    </div>
                                </div>
                            ) : null}
                        </div>
                    ) : null}

                    {activeTab === "shots" && sbOpen ? (
                        <div className="fw-sb-panel">
                            <Input.TextArea rows={3} value={sbText} onChange={(e) => setSbText(e.target.value)} placeholder="粘贴剧本大纲，自动拆成镜头表…" style={{ resize: "none" }} />
                            {sbError ? <span className="text-[11px] text-[#ef4444]">{sbError}</span> : null}
                            <div className="flex justify-end gap-1.5">
                                <Button size="small" autoInsertSpace={false} onClick={() => { setSbOpen(false); setSbError(""); }}>取消</Button>
                                <Button size="small" type="primary" autoInsertSpace={false} loading={sbBusy} disabled={!sbText.trim()} onClick={() => void runStoryboard()}>生成镜头</Button>
                            </div>
                        </div>
                    ) : null}

                    <div className="fw-scroll thin-scrollbar">
                        {activeTab === "shots" ? (
                            doc.shots.length ? (
                                doc.shots.map((s, i) => (
                                    <div
                                        key={s.id}
                                        className={`fw-shot${selection.kind === "shot" && selection.id === s.id ? " active" : ""}`}
                                        onClick={() => jumpToShot(i)}
                                    >
                                        <span className="fw-shot-idx">{String(i + 1).padStart(2, "0")}</span>
                                        <span className="fw-thumb">{s.thumb ? <img src={s.thumb} alt="" /> : <Film size={14} />}</span>
                                        <span className="fw-shot-main">
                                            <span className="fw-shot-desc">{s.description || `镜头 ${i + 1}`}</span>
                                            <span className="fw-shot-meta">
                                                <span>{s.duration}s · {MOTION_LABEL[s.motion]}</span>
                                                {s.videoUrl ? <span className="fw-badge-vid">视频</span> : null}
                                                {videoStatus[s.id] ? <span className={`fw-kf-chip ${videoStatus[s.id]}`}>{videoStatus[s.id] === "queued" ? "排队" : videoStatus[s.id] === "running" ? `${videoElapsedOf(s.id)}s` : "失败"}</span> : null}
                                                {kfStatus[s.id] ? <span className={`fw-kf-chip ${kfStatus[s.id]}`}>{kfStatus[s.id] === "queued" ? "排队" : kfStatus[s.id] === "running" ? `${elapsedOf(s.id)}s` : "失败"}</span> : null}
                                            </span>
                                        </span>
                                        <Popconfirm
                                            zIndex={1260}
                                            title={`删除镜头 ${i + 1}？`}
                                            okText="删除"
                                            cancelText="取消"
                                            okButtonProps={{ danger: true, type: "primary", autoInsertSpace: false, style: { color: "#ffffff" } }}
                                            cancelButtonProps={{ autoInsertSpace: false }}
                                            onConfirm={(e) => { e?.stopPropagation(); deleteShot(s.id); }}
                                            onCancel={(e) => e?.stopPropagation()}
                                        >
                                            <button className="fw-shot-del" title="删除镜头" onClick={(e) => e.stopPropagation()}><Trash2 size={12} /></button>
                                        </Popconfirm>
                                    </div>
                                ))
                            ) : (
                                <div className="fw-empty-hint">还没有镜头<br />点击下方「添加镜头」开始</div>
                            )
                        ) : (
                            (activeTab === "characters" ? doc.characters : doc.scenes).length ? (
                                (activeTab === "characters" ? doc.characters : doc.scenes).map((c) => (
                                    <div
                                        key={c.id}
                                        className={`fw-entity${(activeTab === "characters" ? selection.kind === "character" : selection.kind === "scene") && selection.id === c.id ? " active" : ""}`}
                                        onClick={() => setSelection({ kind: activeTab === "characters" ? "character" : "scene", id: c.id })}
                                    >
                                        <span className="fw-ref">{c.ref ? <img src={c.ref} alt="" /> : activeTab === "characters" ? <User size={15} /> : <MapPin size={15} />}</span>
                                        <span style={{ minWidth: 0 }}>
                                            <span className="fw-entity-name" style={{ display: "block" }}>{c.name || "未命名"}</span>
                                            <span className="fw-entity-desc" style={{ display: "block" }}>{c.description || "无描述"}</span>
                                        </span>
                                    </div>
                                ))
                            ) : (
                                <div className="fw-empty-hint">{activeTab === "characters" ? "还没有角色" : "还没有场景"}<br />点击下方添加</div>
                            )
                        )}
                    </div>

                    <div className="fw-add-foot">
                        <button className="fw-add" onClick={() => (activeTab === "shots" ? addShot() : activeTab === "characters" ? addEntity("character") : addEntity("scene"))}>
                            <Plus size={14} />{activeTab === "shots" ? "添加镜头" : activeTab === "characters" ? "添加角色" : "添加场景"}
                        </button>
                    </div>
                </aside>

                {/* 中：真实画幅监看舞台（真顺序播放） */}
                <main className="fw-col center">
                    <div className="fw-preview-wrap">
                        <div
                            className="fw-stage"
                            ref={stageRef}
                            style={{
                                aspectRatio: stageRatio,
                                width: doc.ratio === "9:16" ? "auto" : "100%",
                                height: doc.ratio === "9:16" ? "100%" : "auto",
                            }}
                        >
                            {doc.shots.length === 0 ? (
                                <div className="fw-empty">
                                    <Sparkles size={26} />
                                    <div className="fw-empty-title">从一个镜头开始</div>
                                    <div className="fw-empty-actions">
                                        <button className="fw-btn primary" style={{ background: "#fafafa", color: "#141414" }} onClick={addShot}><Plus size={14} />添加镜头</button>
                                        <button className="fw-btn" style={{ color: "#eceef2", borderColor: "rgba(255,255,255,0.22)" }} onClick={loadSample}>载入示例</button>
                                    </div>
                                </div>
                            ) : currentShot?.videoUrl ? (
                                <video key={currentShot.id} src={currentShot.videoUrl} controls autoPlay={playing} muted loop playsInline />
                            ) : currentShot?.thumb ? (
                                <img src={currentShot.thumb} alt="" />
                            ) : (
                                <div className="fw-stage-empty">镜头 {previewShotIdx + 1}<br />待生成画面</div>
                            )}

                            {doc.shots.length > 0 && previewShotIdx >= 0 ? (
                                <span className="fw-stage-pill">S{String(previewShotIdx + 1).padStart(2, "0")}</span>
                            ) : null}

                            {doc.shots.length > 0 && currentShot?.subtitle ? (
                                <div
                                    className="fw-sub-overlay"
                                    style={{
                                        ...subPosStyle,
                                        fontSize: subPreviewPx,
                                        color: sstyle.color,
                                        textShadow: subtitleShadow(subStrokePx),
                                    }}
                                >
                                    {wrapSubtitle(currentShot.subtitle, sstyle.maxChars)}
                                </div>
                            ) : null}
                        </div>
                    </div>

                    <div className="fw-preview-bar">
                        <button className="fw-icon-btn" disabled={previewShotIdx <= 0} onClick={() => jumpToShot(Math.max(0, previewShotIdx - 1))}><SkipBack size={14} /></button>
                        <button className="fw-play" disabled={!doc.shots.length} onClick={() => setPlaying((v) => !v)} aria-label={playing ? "暂停" : "播放"}>
                            {playing ? <Pause size={13} /> : <Play size={13} style={{ marginLeft: 2 }} />}
                        </button>
                        <button className="fw-icon-btn" disabled={previewShotIdx < 0 || previewShotIdx >= doc.shots.length - 1} onClick={() => jumpToShot(Math.min(doc.shots.length - 1, previewShotIdx + 1))}><SkipForward size={14} /></button>
                        <span className="fw-time">{formatSec(playhead * totalSeconds)} / {formatSec(totalSeconds)}</span>
                        <span className="fw-shotname">{currentShot ? `S${String(previewShotIdx + 1).padStart(2, "0")}${currentShot.description ? ` · ${currentShot.description}` : ""}` : ""}</span>
                    </div>
                </main>

                {/* 右：属性栏（SettingsSection + OptionTile + 无框微面） */}
                <aside className="fw-col right">
                    <div className="fw-right-head">
                        <span>{selectedShot ? `镜头 ${doc.shots.indexOf(selectedShot) + 1}` : selectedChar ? "角色属性" : selectedScene ? "场景属性" : "属性"}</span>
                        {hasSelection ? (
                            <button className="fw-icon-btn" onClick={() => setSelection({ kind: "none", id: "" })} aria-label="收起"><X size={14} /></button>
                        ) : null}
                    </div>
                    <div className="fw-right-body thin-scrollbar">
                        {selectedShot ? (
                            <>
                                <SettingsSection title="画面描述">
                                    <Input.TextArea rows={2} value={selectedShot.description} onChange={(e) => patchShot(selectedShot.id, { description: e.target.value })} style={{ resize: "none" }} />
                                </SettingsSection>

                                <SettingsSection title="镜头画面">
                                    <div className="fw-card-soft">
                                        <div className="fw-refpick">
                                            <div className="fw-refbig">{selectedShot.thumb ? <img src={selectedShot.thumb} alt="" /> : <Film size={18} />}</div>
                                            <div className="flex flex-wrap gap-1.5">
                                                <Button size="small" autoInsertSpace={false} icon={<Upload size={12} />} onClick={() => pickShotThumb(selectedShot.id)}>上传</Button>
                                                {onGenerateKeyframe ? (
                                                    <Button size="small" autoInsertSpace={false} disabled={queueRunning} onClick={() => void runQueue([selectedShot.id])}>
                                                        {kfStatus[selectedShot.id] === "running" ? `${elapsedOf(selectedShot.id)}s` : "AI 生成"}
                                                    </Button>
                                                ) : null}
                                                {selectedShot.thumb ? (
                                                    <Button size="small" autoInsertSpace={false} onClick={() => patchShot(selectedShot.id, { thumb: undefined })}>移除</Button>
                                                ) : null}
                                            </div>
                                        </div>
                                        {kfStatus[selectedShot.id] === "error" ? <div className="text-[11px] text-[#ef4444]">{kfError[selectedShot.id]}</div> : null}
                                        {(sampleImages || []).length ? (
                                            <div className="fw-thumbstrip thin-scrollbar">
                                                {(sampleImages || []).map((src, i) => (
                                                    <button key={i} className={selectedShot.thumb === src ? "on" : ""} onClick={() => patchShot(selectedShot.id, { thumb: src })}>
                                                        <img src={src} alt="" />
                                                    </button>
                                                ))}
                                            </div>
                                        ) : null}
                                    </div>
                                </SettingsSection>

                                <div className="grid grid-cols-2 gap-2.5">
                                    <SettingsSection title="时长（秒）">
                                        <InputNumber
                                            className="w-full"
                                            min={1}
                                            max={15}
                                            step={0.5}
                                            value={selectedShot.duration}
                                            onChange={(v) => patchShot(selectedShot.id, { duration: Math.min(15, Math.max(1, Number(v) || 1)) })}
                                        />
                                    </SettingsSection>
                                    <SettingsSection title="引用场景">
                                        <Select
                                            className="w-full"
                                            styles={{ popup: { root: { zIndex: 1260 } } }}
                                            value={selectedShot.sceneId || ""}
                                            onChange={(v) => patchShot(selectedShot.id, { sceneId: v })}
                                            options={[{ value: "", label: "无" }, ...doc.scenes.map((c) => ({ value: c.id, label: c.name || "未命名" }))]}
                                        />
                                    </SettingsSection>
                                </div>

                                <SettingsSection title="运镜">
                                    <div className="grid grid-cols-4 gap-1.5">
                                        {(Object.keys(MOTION_LABEL) as Motion[]).map((m) => (
                                            <SettingsOptionTile
                                                key={m}
                                                selected={selectedShot.motion === m}
                                                onClick={() => patchShot(selectedShot.id, { motion: m })}
                                                className="!h-8 !px-0 !text-[11px]"
                                            >
                                                {MOTION_LABEL[m]}
                                            </SettingsOptionTile>
                                        ))}
                                    </div>
                                </SettingsSection>

                                <SettingsSection title="转场">
                                    <div className="grid grid-cols-4 gap-1.5">
                                        {(Object.keys(TRANS_LABEL) as Transition[]).map((t) => (
                                            <SettingsOptionTile
                                                key={t}
                                                selected={selectedShot.transition === t}
                                                onClick={() => patchShot(selectedShot.id, { transition: t })}
                                                className="!h-8 !px-0 !text-[11px]"
                                            >
                                                {TRANS_LABEL[t]}
                                            </SettingsOptionTile>
                                        ))}
                                    </div>
                                </SettingsSection>

                                <SettingsSection title="台词 / 字幕">
                                    <Input.TextArea rows={2} value={selectedShot.subtitle} onChange={(e) => patchShot(selectedShot.id, { subtitle: e.target.value })} style={{ resize: "none" }} />
                                </SettingsSection>

                                {onGenerateVoice ? (
                                    <div className="fw-card-soft">
                                        <div className="flex items-center justify-between text-xs">
                                            <span style={{ color: p.muted }}>配音</span>
                                            <Button size="small" autoInsertSpace={false} disabled={voiceRunning} onClick={() => void runVoiceQueue([selectedShot.id])}>
                                                {voiceStatus[selectedShot.id] === "running" ? `${voiceElapsedOf(selectedShot.id)}s` : selectedShot.voiceUrl ? "重生成" : "生成配音"}
                                            </Button>
                                        </div>
                                        {selectedShot.voiceUrl ? <audio controls src={selectedShot.voiceUrl} style={{ width: "100%", height: 30, colorScheme: isDark ? "dark" : "light" }} /> : null}
                                        {voiceStatus[selectedShot.id] === "error" ? <div className="text-[11px] text-[#ef4444]">{voiceError[selectedShot.id]}</div> : null}
                                    </div>
                                ) : null}

                                {onGenerateVideo ? (
                                    <div className="fw-card-soft">
                                        <div className="text-xs" style={{ color: p.muted }}>生成真视频</div>
                                        {config ? (
                                            <ModelPicker
                                                modelScope="builtin"
                                                plainLabel
                                                config={config}
                                                value={selectedShot.videoModel || videoModel}
                                                onChange={(m) => { setVideoModel(m); patchShot(selectedShot.id, { videoModel: m }); }}
                                                capability="video"
                                                fullWidth
                                            />
                                        ) : (
                                            <Select
                                                className="w-full"
                                                styles={{ popup: { root: { zIndex: 1260 } } }}
                                                placeholder="选择视频模型"
                                                value={selectedShot.videoModel || videoModel || undefined}
                                                onChange={(m) => { setVideoModel(m); patchShot(selectedShot.id, { videoModel: m }); }}
                                                options={(videoModels || []).map((m) => ({ value: m, label: m }))}
                                            />
                                        )}
                                        <div className="flex justify-end">
                                            <Button size="small" type="primary" autoInsertSpace={false} disabled={videoRunning} onClick={() => void runVideoQueue([selectedShot.id])}>
                                                {videoStatus[selectedShot.id] === "running" ? `${videoElapsedOf(selectedShot.id)}s` : selectedShot.videoUrl ? "重生成视频" : "生成视频"}
                                            </Button>
                                        </div>
                                        {videoStatus[selectedShot.id] === "error" ? <div className="text-[11px] text-[#ef4444]">{videoError[selectedShot.id]}</div> : null}
                                    </div>
                                ) : null}

                                <SettingsSection title="引用角色">
                                    {doc.characters.length ? (
                                        <div className="fw-chips">
                                            {doc.characters.map((c) => {
                                                const active = selectedShot.characterIds.includes(c.id);
                                                return (
                                                    <button
                                                        key={c.id}
                                                        className={`fw-chip${active ? " on" : ""}`}
                                                        onClick={() => patchShot(selectedShot.id, { characterIds: active ? selectedShot.characterIds.filter((x) => x !== c.id) : [...selectedShot.characterIds, c.id] })}
                                                    >
                                                        {c.name || "未命名"}
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    ) : (
                                        <span className="text-[11px]" style={{ color: p.faint }}>先在「角色」页签添加</span>
                                    )}
                                </SettingsSection>

                                <Popconfirm
                                    zIndex={1260}
                                    title="删除此镜头？"
                                    okText="删除"
                                    cancelText="取消"
                                    okButtonProps={{ danger: true, type: "primary", autoInsertSpace: false, style: { color: "#ffffff" } }}
                                    cancelButtonProps={{ autoInsertSpace: false }}
                                    onConfirm={() => deleteShot(selectedShot.id)}
                                >
                                    <button className="fw-btn danger"><Trash2 size={13} />删除本镜</button>
                                </Popconfirm>
                            </>
                        ) : selectedChar || selectedScene ? (
                            (() => {
                                const kind: "character" | "scene" = selectedChar ? "character" : "scene";
                                const ent = (selectedChar || selectedScene)!;
                                return (
                                    <>
                                        <SettingsSection title={kind === "character" ? "角色名称" : "场景名称"}>
                                            <Input value={ent.name} onChange={(e) => patchEntity(kind, ent.id, { name: e.target.value })} />
                                        </SettingsSection>
                                        <SettingsSection title="参考图">
                                            <div className="fw-card-soft">
                                                <div className="fw-refpick">
                                                    <div className="fw-refbig">{ent.ref ? <img src={ent.ref} alt="" /> : kind === "character" ? <User size={18} /> : <MapPin size={18} />}</div>
                                                    <div className="flex gap-1.5">
                                                        <Button size="small" autoInsertSpace={false} icon={<Upload size={12} />} onClick={() => pickRef(kind, ent.id)}>上传</Button>
                                                        {ent.ref ? <Button size="small" autoInsertSpace={false} onClick={() => patchEntity(kind, ent.id, { ref: undefined })}>移除</Button> : null}
                                                    </div>
                                                </div>
                                            </div>
                                        </SettingsSection>
                                        {kind === "character" ? (
                                            <div className="fw-card-soft">
                                                <div className="flex items-center justify-between text-xs">
                                                    <span style={{ color: p.muted }}>参考音色</span>
                                                    <div className="flex gap-1">
                                                        <Button size="small" autoInsertSpace={false} icon={<Upload size={12} />} onClick={() => pickVoiceRef(ent.id)}>上传</Button>
                                                        {ent.voiceRef ? <Button size="small" autoInsertSpace={false} onClick={() => patchEntity("character", ent.id, { voiceRef: undefined })}>移除</Button> : null}
                                                    </div>
                                                </div>
                                                {ent.voiceRef ? <audio controls src={ent.voiceRef} style={{ width: "100%", height: 30, colorScheme: isDark ? "dark" : "light" }} /> : null}
                                            </div>
                                        ) : null}
                                        <SettingsSection title="描述">
                                            <Input.TextArea rows={3} value={ent.description} onChange={(e) => patchEntity(kind, ent.id, { description: e.target.value })} style={{ resize: "none" }} />
                                        </SettingsSection>
                                        <Popconfirm
                                            zIndex={1260}
                                            title={`删除「${ent.name || "未命名"}」？`}
                                            okText="删除"
                                            cancelText="取消"
                                            okButtonProps={{ danger: true, type: "primary", autoInsertSpace: false, style: { color: "#ffffff" } }}
                                            cancelButtonProps={{ autoInsertSpace: false }}
                                            onConfirm={() => deleteEntity(kind, ent.id)}
                                        >
                                            <button className="fw-btn danger"><Trash2 size={13} />删除</button>
                                        </Popconfirm>
                                    </>
                                );
                            })()
                        ) : (
                            <div className="fw-none">未选择对象<br />点击左侧镜头、角色或场景编辑</div>
                        )}
                    </div>
                </aside>
            </div>

            {/* ── 多轨时间线 ── */}
            <section className="fw-timeline">
                <div
                    className="fw-ruler"
                    onPointerDown={(e) => {
                        const r = e.currentTarget.getBoundingClientRect();
                        setPlayhead(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)));
                        const move = (ev: PointerEvent) => setPlayhead(Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)));
                        const up = () => {
                            window.removeEventListener("pointermove", move);
                            window.removeEventListener("pointerup", up);
                        };
                        window.addEventListener("pointermove", move);
                        window.addEventListener("pointerup", up);
                    }}
                >
                    {Array.from({ length: ticks }).map((_, i) => (
                        <span key={i}>
                            <span className="fw-tick" style={{ left: `${(i / Math.max(1, ticks - 1)) * 100}%` }} />
                            <span className="fw-tick-label" style={{ left: `${(i / Math.max(1, ticks - 1)) * 100}%` }}>{i * tickStep}s</span>
                        </span>
                    ))}
                </div>

                <div className="fw-tracks">
                    <div className="fw-track video">
                        <div className="fw-track-head"><Film size={12} />画面</div>
                        <div className="fw-track-lane fw-lane-abs" ref={videoLaneRef}>
                            {doc.shots.length ? (
                                doc.shots.map((s, i) => {
                                    const total = totalSeconds || 1;
                                    const left = (segStarts[i] / total) * 100;
                                    const width = (s.duration / total) * 100;
                                    return (
                                        <div
                                            key={s.id}
                                            className={`fw-clip${selection.kind === "shot" && selection.id === s.id ? " active" : ""}`}
                                            style={{ left: `${left}%`, width: `${width}%` }}
                                            draggable
                                            onDragStart={() => setDragId(s.id)}
                                            onDragOver={(e) => e.preventDefault()}
                                            onDrop={() => { if (dragId) moveShot(dragId, s.id); setDragId(null); }}
                                            onClick={() => jumpToShot(i)}
                                        >
                                            <span className="fw-clip-thumb">{s.thumb ? <img src={s.thumb} alt="" /> : <Film size={12} />}</span>
                                            <span className="fw-clip-label">S{String(i + 1).padStart(2, "0")} · {s.duration}s {TRANS_SYMBOL[s.transition]}</span>
                                            <span className="fw-clip-arrows">
                                                <button type="button" className="fw-clip-arrow" disabled={i === 0} onClick={(e) => { e.stopPropagation(); shiftShot(s.id, -1); }}><ChevronLeft size={11} /></button>
                                                <button type="button" className="fw-clip-arrow" disabled={i === doc.shots.length - 1} onClick={(e) => { e.stopPropagation(); shiftShot(s.id, 1); }}><ChevronRight size={11} /></button>
                                            </span>
                                            <span className="fw-clip-resize" onPointerDown={(e) => startResize(e, s.id)} />
                                        </div>
                                    );
                                })
                            ) : (
                                <span className="fw-lane-abs empty" style={{ width: "100%", height: "100%" }}>添加镜头后显示片段块</span>
                            )}
                            {doc.shots.length ? <span className="fw-playhead" style={{ left: `${playhead * 100}%` }} /> : null}
                        </div>
                    </div>

                    <div className="fw-track">
                        <div className="fw-track-head"><Type size={12} />字幕</div>
                        <div className={`fw-track-lane fw-lane-abs${doc.shots.length ? "" : " empty"}`}>
                            {doc.shots.length ? (
                                doc.shots.map((s, i) => {
                                    const total = totalSeconds || 1;
                                    return (
                                        <div
                                            key={s.id}
                                            className={`fw-subclip ${s.subtitle ? "has" : "empty"}`}
                                            style={{ left: `${(segStarts[i] / total) * 100}%`, width: `${(s.duration / total) * 100}%` }}
                                            title={s.subtitle || "无字幕"}
                                        >
                                            {s.subtitle || ""}
                                        </div>
                                    );
                                })
                            ) : (
                                "无字幕"
                            )}
                        </div>
                    </div>

                    <div className="fw-track">
                        <div className="fw-track-head"><Mic size={12} />配音</div>
                        <div className={`fw-track-lane fw-lane-abs${doc.shots.length ? "" : " empty"}`}>
                            {doc.shots.length ? (
                                doc.shots.map((s, i) => {
                                    const total = totalSeconds || 1;
                                    return (
                                        <div
                                            key={s.id}
                                            className={`fw-subclip ${s.voiceUrl ? "has" : "empty"}`}
                                            style={{ left: `${(segStarts[i] / total) * 100}%`, width: `${(s.duration / total) * 100}%` }}
                                        >
                                            {s.voiceUrl ? `♪ ${((s.voiceMs || 0) / 1000).toFixed(1)}s` : "—"}
                                        </div>
                                    );
                                })
                            ) : (
                                "无配音"
                            )}
                        </div>
                    </div>
                </div>
            </section>

            {/* ── 底栏 ── */}
            <footer className="fw-foot">
                <span className="fw-est">共 <b>{doc.shots.length}</b> 镜 · 约 <b>{totalSeconds.toFixed(1)}s</b> · {doc.ratio}</span>
                <span className="fw-spacer" />
                {exporting ? (
                    <span className="fw-export-status">{exportMode === "browser" ? `编码中 ${exportPercent}%` : `导出中… ${exportElapsed}s`}</span>
                ) : exportNotice ? (
                    <span className="fw-export-status bad">{exportNotice}</span>
                ) : exportDoneAt ? (
                    <span className="fw-export-status ok">导出完成 · {new Date(exportDoneAt).toLocaleTimeString("zh-CN", { hour12: false })}</span>
                ) : null}

                <SlidingTabs
                    size="sm"
                    value={exportMode}
                    onChange={(v) => setExportMode(v as "browser" | "server")}
                    items={[
                        { key: "browser", label: "浏览器 MP4" },
                        { key: "server", label: "服务端" },
                    ]}
                />

                {exportUrl ? (
                    <a className="fw-btn" href={exportUrl} download={exportMode === "browser" ? `${doc.projectName || "film"}.mp4` : undefined} target="_blank" rel="noreferrer">
                        下载 MP4
                    </a>
                ) : null}

                <Tooltip title={exportMode === "browser" && !supportsBrowserMp4Export() ? "当前浏览器不支持 WebCodecs" : undefined}>
                    <button
                        className="fw-btn primary"
                        disabled={(exportMode === "server" && !onExportFilm) || exporting || !doc.shots.length}
                        onClick={() => void doExport()}
                    >
                        {exporting ? (exportMode === "browser" ? `${exportPercent}%` : `${exportElapsed}s`) : "导出成片"}
                    </button>
                </Tooltip>
            </footer>

            <input ref={fileRef} type="file" accept="image/*" style={{ display: "none" }} onChange={onRefFile} />
            <input ref={audioFileRef} type="file" accept="audio/*" style={{ display: "none" }} onChange={onVoiceFile} />

            {toast ? <div className={`fw-toast ${toast.tone}`}>{toast.text}</div> : null}
            {authNotice ? (
                <div className="fw-authbar">
                    <span>登录已失效，请重新登录</span>
                    <button className="fw-btn primary" onClick={() => useAuthModalStore.getState().openLoginModal({ reason: "expired", onSuccess: () => setAuthNotice(false) })}>重新登录</button>
                    <button className="fw-btn" onClick={() => setAuthNotice(false)}>关闭</button>
                </div>
            ) : null}
        </div>
    );
}
