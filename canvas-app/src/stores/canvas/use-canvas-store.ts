import { create } from "zustand";

import axios from "axios";
import { nanoid } from "nanoid";
import i18n from "@/i18n";
import { apiGet, apiPost } from "@/services/api/request";
import { contentSignature, sameContent } from "@/stores/canvas/canvas-save-conflict";
import { applyOpsToProject, diffProjectOps, type CanvasDocOp } from "@/stores/canvas/canvas-patch";
import { resolveProjectTitle } from "@/lib/canvas/canvas-project-title";
import { notifyProjectsChanged } from "@/lib/canvas/projects-sync";
import type { CanvasBackgroundMode } from "@/lib/canvas-theme";
import type { CanvasAssistantSession, CanvasConnection, CanvasNodeData, ViewportTransform } from "@/types/canvas";

export type CanvasProject = {
    id: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    chatSessions: CanvasAssistantSession[];
    activeChatId: string | null;
    backgroundMode: CanvasBackgroundMode;
    showImageInfo: boolean;
    viewport: ViewportTransform;
    /** 列表摘要模式下的轻量计数（未拉完整 doc 时供卡片/Agent 显示）。 */
    nodeCount?: number;
    connectionCount?: number;
    /** 置顶时间戳（ms，null/undefined 表示未置顶）。 */
    pinnedAt?: number | null;
    /** 是否已加载完整文档内容；false 表示仅加载了列表摘要，严禁直接覆盖写库。 */
    docLoaded?: boolean;
};

export type CanvasSaveStatus = {
    status: "idle" | "saving" | "saved" | "error";
    savedAt?: string;
};

type CanvasStore = {
    hydrated: boolean;
    projects: CanvasProject[];
    saveStatuses: Record<string, CanvasSaveStatus>;
    /**
     * 保存冲突（同一张画布在别处也被改过）。key = 画布 id。
     * 冲突期间该画布的自动保存被**停掉**，直到用户选择「载入最新版」或「用我这版覆盖」，
     * 否则编辑器里的旧状态会接着把别处的改动覆盖掉。
     */
    saveConflicts: Record<string, CanvasSaveConflict>;
    createProject: (title?: string) => string;
    importProject: (project: Partial<CanvasProject>) => string;
    openProject: (id: string) => CanvasProject | null;
    /** 按需拉取单张画布的完整文档（已加载则直接返回内存副本；并发调用共享同一请求）。 */
    ensureProjectLoaded: (id: string) => Promise<CanvasProject | null>;
    renameProject: (id: string, title: string) => Promise<void>;
    pinProject: (id: string, pinned: boolean) => Promise<void>;
    deleteProjects: (ids: string[]) => void;
    replaceProjects: (projects: CanvasProject[]) => void;
    updateProject: (id: string, patch: Partial<Pick<CanvasProject, "nodes" | "connections" | "chatSessions" | "activeChatId" | "backgroundMode" | "showImageInfo" | "viewport">>) => void;
    /**
     * 只记视口（相机位置），**不触发保存**。
     *
     * 视口变化本来也会整份覆盖写库，于是两个标签页光是各自拖一下画布就会互相把版本号顶旧、
     * 刷出一串内容完全相同的"冲突副本"。视口随下一次真正的内容保存一起落库，
     * 纯视口改动则在离开页面时由 flushPendingSaves 兜一次。
     */
    recordViewport: (id: string, viewport: ViewportTransform) => void;
    /** 登录态变化时由 SessionInit 调用：重新拉取当前用户的项目列表。 */
    syncProjects: () => Promise<void>;
    /** 冲突处理：确认「就要屏幕上这一版」—— 采纳服务端版本号后覆盖过去（页面重载即可走这条，不必调它）。 */
    resolveConflictWithLocal: (id: string) => void;
    /** 从历史版本恢复后直接用服务端行覆盖本地内存与版本号基准。 */
    applyRestoredRow: (row: ServerProjectRow) => void;
    /** 订阅某张画布在多端并发自动 rebase 后的远端增量 ops（供编辑器无回环合入）。 */
    subscribeProjectRebase: (id: string, listener: (remoteOps: CanvasDocOp[]) => void) => () => void;
    /** 登出时清空，避免同一台机器换账号后仍看到上一个人的画布。 */
    resetProjects: () => void;
};

type CanvasSaveConflict = {
    /** 本地那份被另存成的新画布标题（提示用户去哪找）。 */
    copyTitle: string;
    /** 报冲突的时间（本地时间 ISO），用于提示条上的说明。 */
    at: string;
    /** 服务端当前版本：用户选「用我这版覆盖」时要拿它当基准再写一次。 */
    serverVersion: number;
};

const initialViewport: ViewportTransform = { x: 0, y: 0, k: 1 };
const SAVE_DEBOUNCE_MS = 400;
/** 大画布（>300 节点）放宽自动保存防抖至 1.4s，减少 700KB+ JSON 序列化、gzip 与外网隧道写盘频率。 */
const LARGE_CANVAS_NODE_THRESHOLD = 300;
const LARGE_CANVAS_SAVE_DEBOUNCE_MS = 1400;
/**
 * 本页面实例的身份，随每次保存一起交给服务端记住（`canvas_app_docs.updated_by`）。
 *
 * 版本号对不上只说明"有人先写了一次"，**不说明是谁**。分不清就会把
 * "自己上一个还没落地返回的保存"当成"另一个地方在改这张画布"（2026-10-03 admin 单个
 * 标签页撞了 5 次弹窗）。每个页面加载时取一个随机值：同一标签页刷新 = 新身份，
 * 另一个标签页/另一台设备 = 另一个身份，所以"真有人在改"照样会被认出来。
 */
const PAGE_CLIENT_ID = nanoid();
/** 连续自撞超过这个次数就退回"当真冲突处理"，免得把静默自愈变成静默覆盖。 */
const SELF_CONFLICT_LIMIT = 3;

// 服务端行结构（canvasAppModel.touchRow / listDocsSummary）：{ id, title, createdAt(ms), updatedAt(ms), version, doc, summary? }
export type ServerProjectRow = {
    id: string;
    title: string;
    createdAt: number;
    updatedAt: number;
    /** 覆盖写的比对基准：本地每次成功保存后都要跟着服务端走。 */
    version?: number;
    pinnedAt?: number | null;
    summary?: { nodeCount?: number; connectionCount?: number } | null;
    doc: Partial<CanvasProject> | null;
};

const GZIP_UPLOAD_THRESHOLD_BYTES = 32 * 1024;
/** keepalive 关页兜底的安全体量上限（留出余量低于浏览器 64KB 限制）。 */
const KEEPALIVE_MAX_BYTES = 56 * 1024;
/** Patch 体量超过估算全量文档 70% 时自动降级回 PUT（例如批量导入/一键整理）。 */
const PATCH_FALLBACK_RATIO = 0.7;

function stripTransientProjectFields(project: CanvasProject) {
    const { docLoaded: _docLoaded, nodeCount: _nodeCount, connectionCount: _connectionCount, pinnedAt: _pinnedAt, ...persisted } = project;
    return persisted;
}

async function maybeGzipJson(payload: unknown): Promise<{ body: string | Uint8Array; gzipped: boolean }> {
    const text = JSON.stringify(payload);
    if (text.length < GZIP_UPLOAD_THRESHOLD_BYTES || typeof CompressionStream !== "function") {
        return { body: text, gzipped: false };
    }
    try {
        const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
        const buf = await new Response(stream).arrayBuffer();
        if (buf.byteLength > 0 && buf.byteLength < text.length) {
            return { body: new Uint8Array(buf), gzipped: true };
        }
    } catch {
        // 浏览器不支持或压缩异常时无缝回退明文 JSON
    }
    return { body: text, gzipped: false };
}

function rowToProject(row: ServerProjectRow): CanvasProject {
    const hasDoc = Boolean(row.doc && typeof row.doc === "object");
    const doc = row.doc || {};
    const nodes = doc.nodes || [];
    const connections = doc.connections || [];
    return {
        id: row.id,
        // 标题以服务端那一列为准（doc.title 只是镜像，历史上只改了列没改 doc，
        // 用 doc 优先会让「改名后进画布仍是旧名」，见 canvas-project-title.ts）。
        title: resolveProjectTitle(row.title, doc.title),
        createdAt: doc.createdAt || new Date(row.createdAt).toISOString(),
        updatedAt: doc.updatedAt || new Date(row.updatedAt).toISOString(),
        nodes,
        connections,
        chatSessions: doc.chatSessions || [],
        activeChatId: doc.activeChatId ?? null,
        backgroundMode: doc.backgroundMode || "lines",
        showImageInfo: doc.showImageInfo || false,
        viewport: doc.viewport || initialViewport,
        nodeCount: hasDoc ? nodes.length : Number(row.summary?.nodeCount) || 0,
        connectionCount: hasDoc ? connections.length : Number(row.summary?.connectionCount) || 0,
        pinnedAt: row.pinnedAt ? Number(row.pinnedAt) : null,
        docLoaded: hasDoc,
    };
}

export const useCanvasStore = create<CanvasStore>()((set, get) => {
    const setSaveStatus = (id: string, next: CanvasSaveStatus) => {
        set((state) => ({ saveStatuses: { ...state.saveStatuses, [id]: next } }));
    };
    const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
    /**
     * 每个画布「服务端当前版本」的本地镜像，保存时带上它。
     *
     * 没有它，一个开着旧页面的标签页/设备再保存一次，就会把别处刚加的节点整批抹掉
     * （文档是整份 doc_json 覆盖写）—— 2026-10-02 就是这么丢了 24 张凌晨生成的图。
     */
    const baseVersions = new Map<string, number>();
    /** 每个画布最近一次服务端确认的基线快照（供增量 diff 生成 PATCH ops）。 */
    const lastSyncedDocs = new Map<string, CanvasProject>();
    /** 独立视口缓存：避免 recordViewport 更新 projects[] 触发整页重渲染。 */
    const latestViewports = new Map<string, ViewportTransform>();
    /** 远端自动 rebase 监听器（按画布 id）。 */
    const rebaseListeners = new Map<string, Set<(remoteOps: CanvasDocOp[]) => void>>();
    /** 只有视口变了（内容没变）的画布：离开页面时兜一次保存，平时不写库。 */
    const viewportOnlyDirty = new Set<string>();
    /** 正在途中的保存（按画布 id）。同一张画布绝不并发两份 —— 见 persistProject。 */
    const inFlight = new Set<string>();
    /** 在途期间又来了改动的画布：等这一趟落地后用最新快照补一次。 */
    const saveQueued = new Set<string>();
    /** 本页面自己撞自己的次数（按画布 id），写成功一次就清零。 */
    const selfConflicts = new Map<string, number>();
    /** 刚发出、还没落地的创建请求（按画布 id）：改名要排在它后面，否则会撞「画布不存在」。 */
    const createPending = new Map<string, Promise<void>>();
    const localCreatedAt = new Map<string, number>();
    /** 按需拉取单张画布文档的在途去重表。 */
    const docLoadInFlight = new Map<string, Promise<CanvasProject | null>>();

    const emitRebase = (id: string, remoteOps: CanvasDocOp[]) => {
        if (!remoteOps.length) return;
        const listeners = rebaseListeners.get(id);
        if (!listeners || !listeners.size) return;
        for (const fn of listeners) {
            try { fn(remoteOps); } catch { /* ignore */ }
        }
    };

    const projectWithLatestViewport = (id: string, project: CanvasProject): CanvasProject => {
        const vp = latestViewports.get(id);
        return vp ? { ...project, viewport: vp } : project;
    };

    type SaveResponse = {
        ok?: boolean;
        error?: string;
        conflict?: boolean;
        needFullSync?: boolean;
        version?: number;
        lastWriter?: string | null;
        rebased?: boolean;
        remoteOps?: CanvasDocOp[];
        project?: ServerProjectRow;
    };

    const putProject = async (id: string, project: CanvasProject) => {
        const snapshot = projectWithLatestViewport(id, project);
        const payload = { doc: stripTransientProjectFields(snapshot), version: baseVersions.get(id), clientId: PAGE_CLIENT_ID };
        const { body, gzipped } = await maybeGzipJson(payload);
        const response = await axios.request<SaveResponse>({
            url: `/api/canvas-app/projects/${id}`,
            method: "PUT",
            data: body,
            headers: gzipped
                ? { "Content-Type": "application/json", "Content-Encoding": "gzip" }
                : { "Content-Type": "application/json" },
            transformRequest: [(data) => data],
            withCredentials: true,
            // 自己判状态码：409 是「服务端按规则拒绝覆盖」，不是网络故障，不能当普通错误吞掉。
            validateStatus: () => true,
        });
        return { response, snapshot };
    };

    const patchProject = async (id: string, project: CanvasProject, ops: CanvasDocOp[], patchId: string) => {
        const snapshot = projectWithLatestViewport(id, project);
        const payload = {
            baseVersion: baseVersions.get(id),
            clientId: PAGE_CLIENT_ID,
            patchId,
            ops,
        };
        const { body, gzipped } = await maybeGzipJson(payload);
        const response = await axios.request<SaveResponse>({
            url: `/api/canvas-app/projects/${id}`,
            method: "PATCH",
            data: body,
            headers: gzipped
                ? { "Content-Type": "application/json", "Content-Encoding": "gzip" }
                : { "Content-Type": "application/json" },
            transformRequest: [(data) => data],
            withCredentials: true,
            validateStatus: () => true,
        });
        return { response, snapshot };
    };

    const persistProject = (id: string) => {
        // 冲突没解决前停止自动保存：编辑器里还是旧内容，此刻写下去就是覆盖别人。
        if (get().saveConflicts[id]) return;
        const project = get().projects.find((item) => item.id === id);
        if (!project || project.docLoaded === false) return;
        if (inFlight.has(id)) {
            saveQueued.add(id);
            return;
        }
        const baseDoc = lastSyncedDocs.get(id);
        const baseVer = baseVersions.get(id);
        const vp = latestViewports.get(id);
        let ops: CanvasDocOp[] | null = null;
        let usePatch = false;
        if (baseDoc && baseVer) {
            ops = diffProjectOps(baseDoc, project, vp);
            // 零实质变更直接短路，避免空跑网络。
            if (!ops.length) {
                setSaveStatus(id, { status: "saved", savedAt: get().saveStatuses[id]?.savedAt || new Date().toISOString() });
                return;
            }
            const opsLen = JSON.stringify(ops).length;
            const estFullLen = Math.max(1024, (project.nodes?.length || 1) * 512 + (project.connections?.length || 0) * 160);
            usePatch = opsLen <= estFullLen * PATCH_FALLBACK_RATIO || opsLen <= 16 * 1024;
        }

        inFlight.add(id);
        setSaveStatus(id, { status: "saving", savedAt: get().saveStatuses[id]?.savedAt });
        const patchId = usePatch ? nanoid() : "";
        const reqPromise = usePatch && ops
            ? patchProject(id, project, ops, patchId)
            : putProject(id, project);

        void reqPromise
            .then(async ({ response, snapshot }) => {
                const payload = response.data || {};
                // PATCH 成功：同步基线快照，若发生跨端无冲突 rebase 则把 remoteOps 合入本地。
                if (usePatch && payload.ok && typeof payload.version === "number") {
                    baseVersions.set(id, payload.version);
                    selfConflicts.delete(id);
                    const remoteOps = Array.isArray(payload.remoteOps) ? payload.remoteOps : [];
                    const syncedBase = remoteOps.length ? applyOpsToProject(snapshot, remoteOps) : snapshot;
                    lastSyncedDocs.set(id, syncedBase);
                    if (remoteOps.length) {
                        set((state) => ({
                            projects: state.projects.map((item) => (item.id === id ? applyOpsToProject(item, remoteOps) : item)),
                        }));
                        emitRebase(id, remoteOps);
                    }
                    setSaveStatus(id, { status: "saved", savedAt: new Date().toISOString() });
                    return;
                }
                // PUT 成功
                if (!usePatch && payload.ok && payload.project) {
                    baseVersions.set(id, Number(payload.project.version) || 1);
                    lastSyncedDocs.set(id, snapshot);
                    selfConflicts.delete(id);
                    setSaveStatus(id, { status: "saved", savedAt: new Date().toISOString() });
                    return;
                }
                // 服务端尚不支持 PATCH（旧进程灰度）→ 平滑回退 PUT
                if (usePatch && (response.status === 404 || response.status === 405)) {
                    const fallback = await putProject(id, project);
                    const fp = fallback.response.data || {};
                    if (fp.ok && fp.project) {
                        baseVersions.set(id, Number(fp.project.version) || 1);
                        lastSyncedDocs.set(id, fallback.snapshot);
                        selfConflicts.delete(id);
                        setSaveStatus(id, { status: "saved", savedAt: new Date().toISOString() });
                        return;
                    }
                }
                if (response.status === 409 || payload.conflict) {
                    setSaveStatus(id, { status: "error", savedAt: get().saveStatuses[id]?.savedAt });
                    return handleSaveConflict(id, snapshot, Number(payload.version) || 0, payload.lastWriter ?? null, Boolean(payload.needFullSync));
                }
                setSaveStatus(id, { status: "error", savedAt: get().saveStatuses[id]?.savedAt });
                console.warn("[canvas-store] 画布保存失败", payload.error || `HTTP ${response.status}`);
            })
            .catch((error) => {
                setSaveStatus(id, { status: "error", savedAt: get().saveStatuses[id]?.savedAt });
                console.warn("[canvas-store] 画布保存失败", error);
            })
            .finally(() => {
                inFlight.delete(id);
                if (saveQueued.delete(id)) persistProject(id);
            });
    };

    /** 已经为哪个「内容指纹」另存过副本：同一份内容被反复/并发 409 只允许留下一份。 */
    const parkedSignatures = new Map<string, string>();
    /** 正在处理冲突的画布（按 id，不再是全局单锁：那会把另一张画布的冲突整段吞掉、版本号永不回填）。 */
    const conflictResolving = new Set<string>();

    /**
     * 409 的完整处理：**先分清是谁先写的、再问服务端那份长什么样，最后才决定要不要打扰用户**。
     *
     * 三个逐级收窄的出口，对应三类实测噪音：
     * 1. 先写那一次是**本页面自己**发的（重叠保存 / 卸载前的兜底写）→ 采纳新版本号、补发一次，不打扰。
     * 2. 别人写的，但两份**真素材一致**（视口竞争、或对方只多一张还没出图的空卡）→ 静默采纳。
     *      上一版是无条件另存副本，一次事故里刷出 10 份与原件逐字节相同的垃圾画布。
     * 3. 本地确实有对方没有的东西 → 才保住两边、弹窗交给用户选。
     */
    const handleSaveConflict = async (id: string, local: CanvasProject, serverVersion: number, lastWriter: string | null, needFullSync = false) => {
        if (conflictResolving.has(id)) return;
        conflictResolving.add(id);
        try {
            if (needFullSync) lastSyncedDocs.delete(id);
            if (lastWriter === PAGE_CLIENT_ID) {
                const seen = (selfConflicts.get(id) || 0) + 1;
                selfConflicts.set(id, seen);
                if (seen <= SELF_CONFLICT_LIMIT) {
                    baseVersions.set(id, serverVersion);
                    console.info("[canvas-store] 顶旧版本号的正是本页面自己上一个在途保存，已采纳服务端版本并补发一次");
                    saveQueued.add(id);
                    return;
                }
                console.warn("[canvas-store] 与自己的冲突连续超过 3 次，按真冲突处理（不再静默覆盖）");
            }
            const remote = await apiGet<{ project?: ServerProjectRow }>(`/api/canvas-app/projects/${id}`);
            // 无论后面走哪条，本地这份现在都是"基于服务端最新版"了
            baseVersions.set(id, serverVersion);
            const serverProject = remote.project ? rowToProject(remote.project) : null;
            if (!serverProject || sameContent(local, serverProject)) {
                if (serverProject) lastSyncedDocs.set(id, serverProject);
                console.info("[canvas-store] 保存冲突但内容一致（多半是视口竞争或空占位卡），已静默采纳服务端版本");
                return;
            }
            const signature = contentSignature(local);
            if (parkedSignatures.get(id) === signature) return;
            parkedSignatures.set(id, signature);
            await parkLocalCopy(id, local, serverVersion);
        } catch (error) {
            console.warn("[canvas-store] 冲突处理失败", error);
        } finally {
            conflictResolving.delete(id);
        }
    };

    /**
     * 服务端说「这张画布在别处也被改过」，且本地确实有对方没有的内容。这时本地那份与服务器上那份
     * 是两份都真实的劳动，所以先把屏幕上这份另存成一张**新画布**（一份都不丢），再把冲突交给用户决定：
     * 重载看最新版，或点「用我这版覆盖」。绝不自动替用户选。
     */
    const parkLocalCopy = async (id: string, local: CanvasProject, serverVersion: number) => {
        const copyId = nanoid();
        const stampedAt = new Date().toISOString();
        // 标题里的时间必须走本地时区，与画布卡片上那个"更新时间"同一口径：
        // 上一版直接切 ISO 串拿到的是 UTC，同事对着弹窗找不到对应哪一张（2026-10-02 实测差 8 小时）。
        const stamp = new Date().toLocaleString(i18n.resolvedLanguage, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
        const copyTitle = `${i18n.t("canvas.project.conflictCopy")}-${local.title} ${stamp}`;
        const copy: CanvasProject = { ...local, id: copyId, title: copyTitle };
        baseVersions.set(copyId, 1);
        set((state) => ({
            projects: [copy, ...state.projects],
            saveConflicts: { ...state.saveConflicts, [id]: { copyTitle, at: stampedAt, serverVersion } },
        }));
        try {
            const created = await apiPost<{ project?: ServerProjectRow }>("/api/canvas-app/projects", { title: copyTitle, doc: copy });
            if (created.project) baseVersions.set(copyId, Number(created.project.version) || 1);
        } catch (error) {
            console.warn("[canvas-store] 冲突副本保存失败", error);
        }
    };

    const scheduleSave = (id: string) => {
        const existing = saveTimers.get(id);
        if (existing) clearTimeout(existing);
        setSaveStatus(id, { status: "saving", savedAt: get().saveStatuses[id]?.savedAt });
        const project = get().projects.find((item) => item.id === id);
        const nodeCount = project?.nodes?.length ?? 0;
        const delayMs = nodeCount > LARGE_CANVAS_NODE_THRESHOLD ? LARGE_CANVAS_SAVE_DEBOUNCE_MS : SAVE_DEBOUNCE_MS;
        saveTimers.set(
            id,
            setTimeout(() => {
                saveTimers.delete(id);
                persistProject(id);
            }, delayMs),
        );
    };

    // 硬导航/刷新/关页会丢弃未触发的防抖计时器，卸载时立即刷存兜底。
    // keepalive 让 PUT 在页面卸载后仍可送达；文档体量超限（约 64KB）时静默放弃，
    // 上一轮防抖保存的版本仍在，最多丢最近 400ms 的编辑。
    // 这一趟带版本号：版本不一致服务端会直接拒（409）—— 卸载瞬间没法再弹窗让用户选，
    // 但「拒了」比「把别处的改动覆盖掉」好，最多丢自己这 400ms 的编辑。
    const flushPendingSaves = () => {
        const pending = new Set([...saveTimers.keys(), ...viewportOnlyDirty]);
        if (!pending.size) return;
        for (const id of pending) {
            if (get().saveConflicts[id]) continue;
            const project = get().projects.find((item) => item.id === id);
            if (!project || project.docLoaded === false) continue;
            // 已经有一份在路上就别再插第二份进去：并发才是自撞的源头，而在途那份只差最后 400ms。
            if (inFlight.has(id)) continue;
            const base = baseVersions.get(id);
            const baseDoc = lastSyncedDocs.get(id);
            const vp = latestViewports.get(id);
            if (base && baseDoc) {
                const ops = diffProjectOps(baseDoc, project, vp);
                if (!ops.length) continue;
                const body = JSON.stringify({ baseVersion: base, clientId: PAGE_CLIENT_ID, patchId: nanoid(), ops });
                if (body.length <= KEEPALIVE_MAX_BYTES) {
                    void fetch(`/api/canvas-app/projects/${id}`, {
                        method: "PATCH",
                        headers: { "Content-Type": "application/json" },
                        body,
                        keepalive: true,
                    }).catch(() => undefined);
                    baseVersions.set(id, base + 1);
                    lastSyncedDocs.set(id, projectWithLatestViewport(id, project));
                    continue;
                }
            }
            const snapshot = projectWithLatestViewport(id, project);
            const putBody = JSON.stringify({ doc: stripTransientProjectFields(snapshot), version: base, clientId: PAGE_CLIENT_ID });
            if (putBody.length <= KEEPALIVE_MAX_BYTES) {
                void fetch(`/api/canvas-app/projects/${id}`, {
                    method: "PUT",
                    headers: { "Content-Type": "application/json" },
                    body: putBody,
                    keepalive: true,
                }).catch(() => undefined);
                if (base) baseVersions.set(id, base + 1);
                lastSyncedDocs.set(id, snapshot);
            }
        }
        for (const timer of saveTimers.values()) clearTimeout(timer);
        saveTimers.clear();
        viewportOnlyDirty.clear();
    };

    window.addEventListener("pagehide", flushPendingSaves);
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") flushPendingSaves();
    });

    const createOnServer = (project: CanvasProject) => {
        baseVersions.set(project.id, 1);
        lastSyncedDocs.set(project.id, project);
        localCreatedAt.set(project.id, Date.now());
        const pending = apiPost<{ project?: ServerProjectRow }>("/api/canvas-app/projects", { title: project.title, doc: stripTransientProjectFields(project) })
            .then((data) => {
                if (data.project) baseVersions.set(project.id, Number(data.project.version) || 1);
                // 别的上下文（首页 iframe 里的画布库、另一个标签页）得知道多了这一张，
                // 否则它们要等整页刷新才看得见。
                notifyProjectsChanged("create");
            })
            .catch((error) => {
                console.warn("[canvas-store] 画布创建失败", error);
            })
            .finally(() => {
                createPending.delete(project.id);
            });
        // 「新建后立刻改名」会与这条 POST 抢顺序：行还没建出来，改名接口就报「画布不存在」，
        // 结果本地改了名、服务端还是建库时的旧名（首页新建 → 首页改名 → 进画布仍显示未命名）。
        // 记住这趟创建，改名先等它落地。
        createPending.set(project.id, pending);
    };

    // 请求序号：慢的旧请求不能覆盖新结果（切账号时容易撞上）。
    let loadSeq = 0;
    // 在途列表拉取去重：SessionInit 登录就绪与 Dashboard 挂载可能同拍触发 syncProjects，复用同一请求避免双发。
    let syncInFlight: Promise<void> | null = null;
    let syncInFlightSeq = 0;

    /**
     * 拉取当前登录用户的项目列表。
     *
     * 不能在模块加载时直接调 —— 那个时机通常还没登录，接口返回 401，
     * 会被记成「已加载完成 + 0 个项目」，之后登录成功也不重试，
     * 结果是首页能列出项目、点进去却判定「项目不存在」被弹回画布库。
     * 统一由 SessionInit 在登录态就绪后触发。
     */
    const syncProjects = () => {
        if (syncInFlight && syncInFlightSeq === loadSeq) return syncInFlight;
        const seq = ++loadSeq;
        syncInFlightSeq = seq;
        const syncStartedAt = Date.now();
        // 首次加载（hydrated=false）保持未就绪，避免误判项目不存在；后台刷新时不再置回 false，
        // 防止恰好切进画布时把已就绪的编辑器卡在加载壳里。
        const run = (async () => {
            try {
                // 列表页仅拉轻量摘要（?summary=1），不传全量 doc_json；进入单张画布或导出时按需拉完整文档。
                const data = await apiGet<{ projects: ServerProjectRow[] }>("/api/canvas-app/projects?summary=1");
                if (seq !== loadSeq) return;
                const rows = data.projects || [];
                const existingById = new Map(get().projects.map((p) => [p.id, p]));
                const prevVersions = new Map(baseVersions);
                // 版本以服务端为准：每次拉到列表就把本地镜像对齐（新开的标签页也因此拿到最新基准）。
                baseVersions.clear();
                const merged = rows.map((row) => {
                    const serverVer = Number(row.version) || 1;
                    baseVersions.set(row.id, serverVer);
                    const summaryProj = rowToProject(row);
                    const prev = existingById.get(row.id);
                    // 若该画布已在内存中完整加载且服务端版本未变，保留完整 doc 避免重进同一画布重复请求。
                    if (prev && prev.docLoaded !== false && prevVersions.get(row.id) === serverVer && !row.doc) {
                        return {
                            ...prev,
                            title: summaryProj.title,
                            updatedAt: summaryProj.updatedAt,
                            nodeCount: summaryProj.nodeCount,
                            connectionCount: summaryProj.connectionCount,
                            pinnedAt: summaryProj.pinnedAt,
                        };
                    }
                    // 服务端版本已变化或未加载全文时清理旧基线，避免后续 PATCH 使用陈旧基线。
                    if (prevVersions.get(row.id) !== serverVer) {
                        lastSyncedDocs.delete(row.id);
                        latestViewports.delete(row.id);
                    }
                    return summaryProj;
                });
                const serverIds = new Set(rows.map((row) => row.id));
                // 保留本地刚创建、POST 仍在途或晚于本次快照启动的新画布（防止早先发出的 summary 响应
                // 在 POST 刚结束删除 createPending 后到达，把新建画布短暂冲掉）。
                const protectedIds = new Set<string>(createPending.keys());
                const nowMs = Date.now();
                for (const [id, createdAt] of localCreatedAt.entries()) {
                    if (createdAt >= syncStartedAt - 2000) protectedIds.add(id);
                    else if (nowMs - createdAt > 30_000) localCreatedAt.delete(id);
                }
                const pendingCreated: CanvasProject[] = [];
                for (const id of protectedIds) {
                    if (serverIds.has(id)) continue;
                    const localProj = existingById.get(id);
                    if (localProj) {
                        pendingCreated.push(localProj);
                        baseVersions.set(id, prevVersions.get(id) ?? 1);
                    }
                }
                set({
                    projects: pendingCreated.length ? [...pendingCreated, ...merged] : merged,
                    hydrated: true,
                    // 重拉列表意味着页面即将以服务端内容为准，挂着的冲突提示就此了结。
                    saveConflicts: {},
                });
            } catch (error) {
                if (seq !== loadSeq) return;
                console.warn("[canvas-store] 画布列表加载失败", error);
                set({ hydrated: true });
            } finally {
                if (syncInFlightSeq === seq) syncInFlight = null;
            }
        })();
        syncInFlight = run;
        return run;
    };

    return {
        hydrated: false,
        projects: [],
        saveStatuses: {},
        saveConflicts: {},
        createProject: (title = i18n.t("canvas.project.untitled")) => {
            const now = new Date().toISOString();
            const id = nanoid();
            const project: CanvasProject = {
                id,
                title,
                createdAt: now,
                updatedAt: now,
                nodes: [],
                connections: [],
                chatSessions: [],
                activeChatId: null,
                backgroundMode: "lines",
                showImageInfo: false,
                viewport: initialViewport,
                nodeCount: 0,
                connectionCount: 0,
                docLoaded: true,
            };
            set((state) => ({ projects: [project, ...state.projects] }));
            createOnServer(project);
            return id;
        },
        importProject: (source) => {
            const now = new Date().toISOString();
            const nodes = source.nodes || [];
            const connections = source.connections || [];
            const project: CanvasProject = {
                id: nanoid(),
                title: source.title || i18n.t("canvas.project.imported"),
                createdAt: source.createdAt || now,
                updatedAt: now,
                nodes,
                connections,
                chatSessions: source.chatSessions || [],
                activeChatId: source.activeChatId || null,
                backgroundMode: source.backgroundMode || "lines",
                showImageInfo: source.showImageInfo || false,
                viewport: source.viewport || initialViewport,
                nodeCount: nodes.length,
                connectionCount: connections.length,
                docLoaded: true,
            };
            set((state) => ({ projects: [project, ...state.projects] }));
            createOnServer(project);
            return project.id;
        },
        openProject: (id) => {
            return get().projects.find((item) => item.id === id) || null;
        },
        ensureProjectLoaded: async (id) => {
            const existing = get().projects.find((item) => item.id === id);
            if (existing && existing.docLoaded !== false) return existing;
            const pending = docLoadInFlight.get(id);
            if (pending) return pending;
            const seqAtStart = loadSeq;
            const req = (async () => {
                try {
                    const data = await apiGet<{ project?: ServerProjectRow }>(`/api/canvas-app/projects/${encodeURIComponent(id)}`);
                    if (seqAtStart !== loadSeq) return null;
                    if (!data.project) return null;
                    const loaded = rowToProject(data.project);
                    baseVersions.set(id, Number(data.project.version) || 1);
                    lastSyncedDocs.set(id, loaded);
                    latestViewports.set(id, loaded.viewport);
                    set((state) => {
                        const exists = state.projects.some((item) => item.id === id);
                        return {
                            projects: exists
                                ? state.projects.map((item) => (item.id === id ? loaded : item))
                                : [loaded, ...state.projects],
                        };
                    });
                    return loaded;
                } catch (error) {
                    console.warn("[canvas-store] 画布文档按需加载失败", error);
                    return null;
                } finally {
                    docLoadInFlight.delete(id);
                }
            })();
            docLoadInFlight.set(id, req);
            return req;
        },
        renameProject: (id, title) => {
            const wanted = title.trim();
            set((state) => ({
                projects: state.projects.map((project) => (project.id === id ? { ...project, title: wanted || project.title, updatedAt: new Date().toISOString() } : project)),
            }));
            // 列表里可能根本没有这条（列表是登录时拉的，首页又单独拉了一份 —— 别的设备上
            // 新建的画布就只在前者里）。这时仍然要发请求，否则「首页改得到、进画布还是旧名」。
            const next = get().projects.find((item) => item.id === id);
            const nextTitle = next ? next.title : wanted;
            if (!nextTitle) return Promise.resolve();
            // 只走专用改名接口：它只动标题列（顺带拉齐 doc 里的镜像）、不动版本号，
            // 因此不会让别处开着的画布撞 409。**刻意不发整份 PUT** —— 那次覆盖写会把
            // 本地这份快照（可能还没同步到最新）整份盖回去，为一个改名字冒丢节点的风险不值。
            const send = () =>
                apiPost(`/api/canvas-app/projects/${id}/rename`, { title: nextTitle })
                    .then(() => {
                        // 本地这份已经乐观改过了；通知其它上下文（首页 / 画布库 / 别的标签页）
                        // 重新对齐，否则它们停在旧名字上，只有刷新才对。
                        notifyProjectsChanged("rename");
                    })
                    .catch((error) => {
                        console.warn("[canvas-store] 画布重命名失败", error);
                    });
            // 新建的那一行可能还在路上（首页新建 → 立刻改名），得等它建完再改。
            const creating = createPending.get(id);
            return creating ? creating.then(send) : send();
        },
        pinProject: (id, pinned) => {
            const prevProject = get().projects.find((item) => item.id === id);
            const prevPinnedAt = prevProject?.pinnedAt ?? null;
            const optimisticPinnedAt = pinned ? Date.now() : null;
            set((state) => ({
                projects: state.projects.map((project) => (project.id === id ? { ...project, pinnedAt: optimisticPinnedAt } : project)),
            }));
            const send = () =>
                apiPost<{ project?: ServerProjectRow }>(`/api/canvas-app/projects/${id}/pin`, { pinned })
                    .then((res) => {
                        const serverPinnedAt = res?.project?.pinnedAt ?? optimisticPinnedAt;
                        set((state) => ({
                            projects: state.projects.map((project) => (project.id === id ? { ...project, pinnedAt: serverPinnedAt } : project)),
                        }));
                        notifyProjectsChanged("pin");
                    })
                    .catch((error) => {
                        set((state) => ({
                            projects: state.projects.map((project) => (project.id === id ? { ...project, pinnedAt: prevPinnedAt } : project)),
                        }));
                        console.warn("[canvas-store] 画布置顶失败", error);
                    });
            const creating = createPending.get(id);
            return creating ? creating.then(send) : send();
        },
        deleteProjects: (ids) => {
            set((state) => {
                const projects = state.projects.filter((project) => !ids.includes(project.id));
                return { projects };
            });
            for (const id of ids) {
                const timer = saveTimers.get(id);
                if (timer) {
                    clearTimeout(timer);
                    saveTimers.delete(id);
                }
            }
            void apiPost("/api/canvas-app/projects/delete", { ids })
                .then(() => notifyProjectsChanged("delete"))
                .catch((error) => {
                    console.warn("[canvas-store] 画布删除失败", error);
                });
        },
        replaceProjects: (projects) => set({ projects }),
        updateProject: (id, patch) => {
            set((state) => ({
                projects: state.projects.map((project) =>
                    project.id === id
                        ? {
                              ...project,
                              ...patch,
                              docLoaded: true,
                              nodeCount: patch.nodes ? patch.nodes.length : project.nodeCount,
                              connectionCount: patch.connections ? patch.connections.length : project.connectionCount,
                              updatedAt: new Date().toISOString(),
                          }
                        : project,
                ),
            }));
            viewportOnlyDirty.delete(id); // 这一次会连视口一起写进去，不必再兜
            scheduleSave(id);
        },
        recordViewport: (id, viewport) => {
            // 仅更新非响应式缓存与脏标记，不再替换 projects[] 触发整页重渲染。
            latestViewports.set(id, viewport);
            viewportOnlyDirty.add(id);
        },
        syncProjects,
        resolveConflictWithLocal: (id) => {
            const conflict = get().saveConflicts[id];
            if (!conflict) return;
            // 采纳服务端的当前版本号，清空基线以触发全量 PUT 覆盖。
            baseVersions.set(id, conflict.serverVersion);
            lastSyncedDocs.delete(id);
            selfConflicts.delete(id);
            parkedSignatures.delete(id);
            set((state) => {
                const next = { ...state.saveConflicts };
                delete next[id];
                return { saveConflicts: next };
            });
            scheduleSave(id);
        },
        applyRestoredRow: (row) => {
            const loaded = rowToProject(row);
            baseVersions.set(row.id, Number(row.version) || 1);
            lastSyncedDocs.set(row.id, loaded);
            latestViewports.set(row.id, loaded.viewport);
            selfConflicts.delete(row.id);
            parkedSignatures.delete(row.id);
            set((state) => {
                const nextConflicts = { ...state.saveConflicts };
                delete nextConflicts[row.id];
                const exists = state.projects.some((p) => p.id === row.id);
                return {
                    projects: exists
                        ? state.projects.map((p) => (p.id === row.id ? loaded : p))
                        : [loaded, ...state.projects],
                    saveConflicts: nextConflicts,
                    saveStatuses: {
                        ...state.saveStatuses,
                        [row.id]: { status: "saved", savedAt: new Date().toISOString() },
                    },
                };
            });
        },
        subscribeProjectRebase: (id, listener) => {
            let setForId = rebaseListeners.get(id);
            if (!setForId) {
                setForId = new Set();
                rebaseListeners.set(id, setForId);
            }
            setForId.add(listener);
            return () => {
                const cur = rebaseListeners.get(id);
                if (!cur) return;
                cur.delete(listener);
                if (!cur.size) rebaseListeners.delete(id);
            };
        },
        resetProjects: () => {
            // 作废在途请求，并丢掉上一位用户的列表（画布名、缩略图都算隐私）。
            loadSeq += 1;
            syncInFlight = null;
            for (const timer of saveTimers.values()) clearTimeout(timer);
            saveTimers.clear();
            baseVersions.clear();
            lastSyncedDocs.clear();
            latestViewports.clear();
            rebaseListeners.clear();
            viewportOnlyDirty.clear();
            parkedSignatures.clear();
            saveQueued.clear();
            selfConflicts.clear();
            conflictResolving.clear();
            createPending.clear();
            localCreatedAt.clear();
            docLoadInFlight.clear();
            set({ projects: [], hydrated: false, saveStatuses: {}, saveConflicts: {} });
        },
    };
});

// 调试用：暴露到 window 供自动化测试观测画布节点数
if (typeof window !== "undefined") {
    (window as unknown as Record<string, unknown>).__canvasStore = useCanvasStore;
}
