import { fetchAssetRecords, saveAssetRecords } from "@/services/api/user-assets";
import { fetchAssetGroupRecords, saveAssetGroupRecords } from "@/services/api/user-asset-groups";
import { fetchAgentThreadRecords, saveAgentThreadRecords, type AgentThreadRecord } from "@/services/api/agent-threads";
import { fetchWorkflowTemplateRecords, saveWorkflowTemplateRecords } from "@/services/api/workflow-template-records";
import { fetchSmartToolsHistoryRecords, saveSmartToolsHistoryRecords } from "@/services/api/smart-tools-history";
import { fetchUserData, saveUserData, deleteUserData } from "@/services/api/user-data";
import { mergeAssets, toRecord, type AssetRecord } from "@/services/asset-merge";
import { groupToRecord, localGroupRecords, mergeGroupRecords, type GroupRecord } from "@/services/asset-group-merge";
import { mergeSmartToolsHistory, toSmartToolsSyncRecords } from "@/services/smart-tools-history-merge";
import { exportWorkbenchLogs, notifyWorkbenchLogChange, replaceWorkbenchLogs, subscribeWorkbenchLogChange, type WorkbenchKind } from "@/services/workbench-log-store";
import { applyTemplateRecords, localTemplateRecords, subscribeTemplateChanges } from "@/services/workflow-templates";
import { ASSET_STORE_KEY, useAssetStore, type Asset, type AssetGroup } from "@/stores/use-asset-store";
import { CONFIG_STORE_KEY, LOCAL_COMFY_CHANNEL_ID, localComfyChannel, useConfigStore, type AiConfig } from "@/stores/use-config-store";
import {
    readSmartToolsHistorySnapshot,
    subscribeSmartToolsHistoryChange,
    useSmartToolsStore,
} from "@/stores/use-smart-tools-store";
import {
    applySyncedQuickToolsMap,
    exportQuickToolsMap,
    notifyQuickToolsChange,
    subscribeQuickToolsChange,
    type StoredQuickToolsMap,
} from "@/components/canvas/canvas-image-toolbar-tools";
import { useAgentStore } from "@/stores/use-agent-store";
import {
    WEB_THREADS_MAX,
    loadWebThreadTombstones,
    loadWebThreads,
    mergeWebThreadRecords,
    notifyWebThreadsSynced,
    repairHomogenizedWebThreads,
    replaceWebThreads,
    saveWebThreadTombstones,
    subscribeWebThreadsChange,
} from "@/lib/agent/web-agent-runtime";

/**
 * 「跟账号走」的用户数据同步。
 *
 * 为什么需要：localStorage / IndexedDB **按 origin 隔离**，而 localStorage 是 zustand 的持久化后端。
 * 同一账号在 `http://127.0.0.1:3230` 配好的生图参数与渠道、加好的资产、生图工作台历史、Agent 聊天记录，
 * 换到 `https://rasgoai.top` 打开就全没了。画布文档与素材 blob 本来就在服务端（按 owner_id），
 * 不受影响 —— 缺的正是这几块纯前端本地数据。
 *
 * 四块数据、两种机制（2026-10-25）：
 *   - **配置 / 工作台历史**：整份 JSON 快照（`/api/user-data/:domain`），服务端有记录就以它为准覆盖本地。
 *     这两块是「单值配置」语义，整份替换是对的；但仍要**用 `hasContent()` 判断而非真值**，
 *     因为空数组/空对象在 JS 里是真值（`[]` 曾让每次登录都清空本机资产库）。
 *   - **资产库 / Agent 线程 / 工作流模板**：逐条记录 + 墓碑（`/api/user-assets`、`/api/agent-threads`、
 *     `/api/workflow-templates`），按 id **并集合并**。
 *     整份替换表达不了「增 / 删 / 改」：A 机加、B 机加会互相覆盖，删除也不会传播；
 *     这三块每台设备都会增删，必须并集合并；时间戳在 payload 里跟着记录过海。
 */

const DEBOUNCE_MS = 1200;

let suspended = true;
const timers = new Map<string, number>();
const unsubscribers: Array<() => void> = [];
let started = false;

/** 上传失败重试队列（见 createRetryLoop 的说明）。 */
const MAX_RETRY_DELAY_MS = 60_000;

/**
 * 「服务端有数据吗」的判断。
 *
 * ⚠️ **不能用 `if (snapshot.data)`**：`[]` 与 `{}` 在 JS 里都是真值。资产域曾因此被判定为
 * 「服务端有数据」，于是每次登录都用空数组覆盖本机资产库并回写 —— 自锁，实测五个账号全中招。
 * 空数组/空对象一律视为「服务端没有数据」，走「把本机数据上传」那条分支。
 */
function hasContent(value: unknown): boolean {
    if (value === null || value === undefined) return false;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === "object") return Object.keys(value as object).length > 0;
    if (typeof value === "string") return value.length > 0;
    return true;
}

function scheduleUpload(domain: string, send: () => Promise<unknown>, onFail?: () => void) {
    if (suspended) return;
    const existing = timers.get(domain);
    if (existing) window.clearTimeout(existing);
    timers.set(
        domain,
        window.setTimeout(() => {
            timers.delete(domain);
            void send().catch(() => {
                // 上传失败不能一丢了之：原来这里只留注释、没有任何重试，于是「加完资产马上关页面」
                // 或「那一刻隧道抽风」的变更就永远到不了服务端（跨设备看不到，本机却一切正常）。
                onFail?.();
            });
        }, DEBOUNCE_MS),
    );
}

/** 指数退避重试（最多 1 分钟一次），成功或页面卸载为止。每条通道一个独立实例。 */
function createRetryLoop() {
    let timer: number | null = null;
    let attempt = 0;
    function retry(send: () => Promise<unknown>) {
        if (suspended || timer !== null) return;
        attempt += 1;
        const delay = Math.min(MAX_RETRY_DELAY_MS, DEBOUNCE_MS * 2 ** Math.min(attempt, 6));
        timer = window.setTimeout(() => {
            timer = null;
            void send()
                .then(() => {
                    attempt = 0;
                })
                .catch(() => retry(send));
        }, delay);
    }
    function cancel() {
        if (timer !== null) window.clearTimeout(timer);
        timer = null;
        attempt = 0;
    }
    return { retry, cancel };
}

const retryAssets = createRetryLoop();
const retryGroups = createRetryLoop();
const retrySmartTools = createRetryLoop();
const retryAgentThreads = createRetryLoop();
const dirtyAgentThreadIds = new Set<string>();
let smartToolsSyncInFlight: Promise<void> | null = null;
let lastSmartToolsPullAt = 0;
const SMART_TOOLS_PULL_THROTTLE_MS = 8_000;

/**
 * 一条资产 → 可上传的记录：剥掉 `blob:` 句柄（跨 origin 无意义），保留 storageKey 与 data: 内联数据。
 * 剥离后 `restoreAssetUrls()` 能从 storageKey 把 URL 复原回来，所以不丢信息。
 *
 * `createdAt` / `updatedAt` **留在 payload 里**：它们要跟着资产一起过海，否则另一台机器合并出来的
 * 资产缺时间戳（列表排序会退化、下次上传又会把时间戳刷成「现在」，把本地旧副本顶成新版本）。
 * 记录顶层的 `updatedAt` 只用于合并比较，两者分工不同。
 */
function assetToRecord(asset: Asset): AssetRecord {
    const stripBlob = (value: string) => (value?.startsWith("blob:") ? "" : value);
    const { id, ...payload } = asset;
    const clean =
        asset.kind === "text"
            ? payload
            : asset.kind === "video"
              ? { ...payload, coverUrl: stripBlob(asset.coverUrl), data: { ...asset.data, url: stripBlob(asset.data.url) } }
              : { ...payload, coverUrl: stripBlob(asset.coverUrl), data: { ...asset.data, dataUrl: stripBlob(asset.data.dataUrl) } };
    return toRecord(asset, clean);
}

/** 记录里的图片字段可能只剩 storageKey（dataUrl 空），交给资产 store 的 storage 层去解析。 */
function restoreAssetUrls(assets: Asset[]): Asset[] {
    return assets.map((asset) => {
        if (asset.kind === "image") {
            const url = asset.data.dataUrl || (asset.data.storageKey ? `/api/fs/raw/${asset.data.storageKey.replace(/^image:/, "")}` : "");
            return { ...asset, data: { ...asset.data, dataUrl: url } };
        }
        if (asset.kind === "video") {
            const url = asset.data.url || (asset.data.storageKey ? `/api/fs/raw/${asset.data.storageKey.replace(/^media:/, "")}` : "");
            return { ...asset, data: { ...asset.data, url } };
        }
        return asset;
    });
}

/** 当前本机资产 + 墓碑 → 待上传记录（新增/更新带 payload，删除带 deletedAt）。 */
function localAssetRecords(): AssetRecord[] {
    const state = useAssetStore.getState();
    const records = state.assets.map(assetToRecord);
    const tombstones = state.deletedIds || {};
    for (const [id, at] of Object.entries(tombstones)) {
        records.push({ id, payload: null, updatedAt: at, deletedAt: at });
    }
    return records;
}

/** 当前本机 Agent 线程 + 墓碑 → 待上传记录（thread 在 payload 里，时间戳跟着记录过海）。
 *  传 onlyIds 时只打包发生变化的几条记录（避免每次对话收尾把几十条数 MB 历史全量重传）。 */
async function localAgentThreadRecords(onlyIds?: ReadonlySet<string>): Promise<AgentThreadRecord[]> {
    const threads = await loadWebThreads();
    const records: AgentThreadRecord[] = [];
    for (const thread of threads) {
        if (onlyIds && !onlyIds.has(thread.id)) continue;
        records.push({
            id: thread.id,
            thread,
            createdAt: thread.createdAt,
            updatedAt: thread.updatedAt,
        });
    }
    const tombstones = await loadWebThreadTombstones();
    for (const [id, at] of Object.entries(tombstones)) {
        if (onlyIds && !onlyIds.has(id)) continue;
        records.push({ id, thread: null, updatedAt: at, deletedAt: at });
    }
    return records;
}

/** 增量回传本机刚发生变化的 Agent 线程/墓碑；失败时把 dirty id 放回队列留给指数退避重试。 */
async function uploadDirtyAgentThreads() {
    if (!dirtyAgentThreadIds.size) return;
    const batch = new Set(dirtyAgentThreadIds);
    batch.forEach((id) => dirtyAgentThreadIds.delete(id));
    try {
        const records = await localAgentThreadRecords(batch);
        if (records.length) await saveAgentThreadRecords(records);
    } catch (error) {
        batch.forEach((id) => dirtyAgentThreadIds.add(id));
        throw error;
    }
}

async function syncConfigDomain() {
    const snapshot = await fetchUserData<AiConfig>("config");
    if (hasContent(snapshot.data)) {
        // 服务端有记录 → 以它为准覆盖本地（再叠加服务端渠道/团队默认，见 session-init 的调用顺序）。
        // 内置 local-comfyui 始终以当前前端定义的 localComfyChannel() 刷新，防止云端老快照里
        // 残留的「（本地）」「· 音乐（本地·快）」等旧后缀在登录后反复盖回。
        useConfigStore.setState((state) => {
            const merged: AiConfig = { ...state.config, ...snapshot.data };
            if (Array.isArray(merged.channels)) {
                merged.channels = merged.channels.filter((ch) => ch.id !== LOCAL_COMFY_CHANNEL_ID);
            }
            return { config: merged };
        });
    } else {
        await saveUserData("config", useConfigStore.getState().config);
    }
}

async function syncNodeQuickToolsDomain() {
    const snapshot = await fetchUserData<StoredQuickToolsMap>("node-quick-tools");
    if (snapshot.data && typeof snapshot.data === "object" && !Array.isArray(snapshot.data)) {
        applySyncedQuickToolsMap(snapshot.data);
        return;
    }
    const localMap = exportQuickToolsMap();
    if (Object.keys(localMap).length > 0) {
        await saveUserData("node-quick-tools", localMap);
    }
}

/**
 * 资产：拉服务端记录 → 按 id 并集合并（不是覆盖）。
 *
 * 合并方向是「服务端记录 + 本机资产 → 结果」，墓碑无条件优先（删除传播，见 `asset-merge.ts`）。
 * 合并完成后把**结果全量**回传一次：本机新增的、以及被服务端判死的，都要让服务端知道。
 * 这次上传是幂等的（服务端 upsert 只在时间戳更新时才覆盖），重复提交不会互相打回旧值。
 */
async function syncAssetDomain() {
    const { records } = await fetchAssetRecords(0);
    const local = useAssetStore.getState().assets;
    const merged = restoreAssetUrls(mergeAssets(local, records));

    const tombstones: Record<string, number> = {};
    for (const record of records) {
        if (record.deletedAt) tombstones[record.id] = record.deletedAt;
    }
    // 不走 setState 直接改，是为了避免触发下面订阅里的防抖上传（水合期间本来就挂起，这里只是显式）。
    useAssetStore.getState().applyMerge(merged, tombstones);

    await saveAssetRecords(localAssetRecords());
}

/**
 * Agent 线程：拉服务端记录 → 按 id 并集合并（不是覆盖）。
 *
 * 同资产库机制：改按 updatedAt 取新；**墓碑无条件优先**（删除传播）——本机已删的线程
 * 不因服务端还存着而复活，服务端删了的在本机也删。合并后全量回传一次。
 */
async function syncAgentThreadDomain() {
    const { records } = await fetchAgentThreadRecords(0);
    // 先修被旧版批量重存抹平的时间戳（见 repairHomogenizedWebThreads 注释），再做并集合并。
    const local = await repairHomogenizedWebThreads();
    const localTombstones = await loadWebThreadTombstones();
    const { merged, tombstones } = mergeWebThreadRecords(local, records, localTombstones, WEB_THREADS_MAX);

    // 原子整批写回本地 IndexedDB（不再逐条 saveWebThread 跑 N 次读改写），并落本机墓碑表。
    await replaceWebThreads(merged);
    await saveWebThreadTombstones(tombstones);
    // 通知已挂载的 Agent 面板刷新历史列表并在当前画布为空时补做自动恢复（消除刷新竞态）。
    notifyWebThreadsSynced();

    await saveAgentThreadRecords(await localAgentThreadRecords());
}

async function syncWorkbenchDomain(kind: WorkbenchKind) {
    const domain = kind === "video" ? "video-workbench" : "image-workbench";
    const snapshot = await fetchUserData<unknown[]>(domain);
    if (hasContent(snapshot.data)) {
        await replaceWorkbenchLogs(kind, snapshot.data as Array<{ id?: string }>);
        // 工作台日志已按用户作用域分库（workbench-log-store）：登录后本地库是空的，快照写回后要
        // 通知已挂载页面 refreshLogs，否则 /image「最近生成」首屏会停在空态（分库前看不出这个问题）。
        notifyWorkbenchLogChange(kind);
    } else {
        await saveUserData(domain, await exportWorkbenchLogs(kind));
    }
}

/**
 * 旧快照域 `asset-groups` 的一次性迁移。
 *
 * 2026-10-26 的初版把分组塞在整份快照里（缺陷见下），已经有用户的建组动作只落在那里。
 * 换到逐条通道后必须把它们捞过来，否则那些分组会永久丢失。迁移完立刻删掉旧域 ——
 * **只读一次**，之后任何人再往快照里写都不会覆盖记录通道的数据。
 */
async function migrateLegacyGroupSnapshot() {
    const snapshot = await fetchUserData<{ groups?: AssetGroup[]; deleted?: Record<string, number> }>("asset-groups");
    const legacy = snapshot.data;
    if (!legacy) return;
    const legacyRecords: GroupRecord[] = [];
    for (const group of legacy.groups || []) {
        if (!group?.id) continue;
        legacyRecords.push(groupToRecord({ id: group.id, name: group.name, createdAt: group.createdAt, updatedAt: group.updatedAt }));
    }
    for (const [id, at] of Object.entries(legacy.deleted || {})) {
        legacyRecords.push({ id, payload: null, updatedAt: Number(at) || 0, deletedAt: Number(at) || 0 });
    }
    if (legacyRecords.length) {
        const state = useAssetStore.getState();
        const merged = mergeGroupRecords(state.groups || [], state.deletedGroupIds || {}, legacyRecords);
        useAssetStore.getState().applyGroupMerge(merged.groups, merged.deletedGroupIds);
    }
    await deleteUserData("asset-groups");
}

/**
 * 资产分组：**逐条记录 + 墓碑**通道（`/api/user-asset-groups`），与资产库 / 工作流模板同构。
 *
 * ⚠️ 别再退回 `/api/user-data/asset-groups` 那份整份快照（2026-10-27 实测事故）：
 * 快照的写入是**无条件整份覆盖**，所以任何一台「本机分组为空」的设备登录后回传一次，
 * 就把服务端别处的分组全部抹掉 —— 用户 admin 昨天建的分组在换电脑登录后消失，
 * 库里只剩 `{"groups":[],"deleted":{}}`，而资产上的 groupId 还在（资产走逐条通道没受影响）。
 * 自带墓碑也救不了：墓碑只解决「删除不传播」，解决不了「空快照覆盖非空快照」。
 * 逐条 upsert 后，服务端只在时间戳更新时才覆盖，空表上传等于没事发生。
 */
async function syncAssetGroupsDomain() {
    // 先捞旧快照里的存量分组（一次性），再走记录通道。
    try {
        await migrateLegacyGroupSnapshot();
    } catch {
        /* 旧域读不到/删不掉都不该挡住主流程 */
    }

    const { records } = await fetchAssetGroupRecords(0);
    const state = useAssetStore.getState();
    const merged = mergeGroupRecords(state.groups || [], state.deletedGroupIds || {}, records);
    useAssetStore.getState().applyGroupMerge(merged.groups, merged.deletedGroupIds);

    // 合并结果全量回传一次：本机新建的、以及被服务端判死的（墓碑）都要让服务端知道。
    // 幂等（服务端按 updatedAt 判断覆盖），重复提交不会互相打回旧值。
    await saveAssetGroupRecords(localGroupRecords(merged.groups, merged.deletedGroupIds));
}

/** 工作流模板：拉服务端记录 → 按 id 并集合并（墓碑优先，合并规则在 `workflow-templates.ts`），合并后全量回传一次。 */
async function syncWorkflowTemplatesDomain() {
    const { records } = await fetchWorkflowTemplateRecords(0);
    applyTemplateRecords(records);
    await saveWorkflowTemplateRecords(localTemplateRecords());
}

/**
 * 智能工具历史：拉服务端记录 → 按 id 并集合并（墓碑优先，同资产库/分组机制）。
 * 先拉远端、再读本机最新快照做并集合并，避免请求在途期间新完成的任务或删除墓碑被旧响应覆盖；
 * 仅当本机存在云端缺失或更新的记录/墓碑时才回传，空设备不会抹掉云端历史。
 */
async function syncSmartToolsHistoryDomain() {
    if (smartToolsSyncInFlight) return smartToolsSyncInFlight;
    const task = (async () => {
        const { records: remoteRecords } = await fetchSmartToolsHistoryRecords(0);
        const { records: localRecords, tombstones: localTombstones } = await readSmartToolsHistorySnapshot();
        const merged = mergeSmartToolsHistory(localRecords, localTombstones, remoteRecords);
        await useSmartToolsStore.getState().applyCloudMerge(merged.records, merged.tombstones);
        if (merged.needsUpload) {
            await saveSmartToolsHistoryRecords(toSmartToolsSyncRecords(merged.records, merged.tombstones));
        }
        lastSmartToolsPullAt = Date.now();
    })();
    smartToolsSyncInFlight = task;
    try {
        await task;
    } finally {
        if (smartToolsSyncInFlight === task) smartToolsSyncInFlight = null;
    }
}

/** 供智能工具页切回前台 / 生成历史刷新时主动静默拉取最新跨设备记录（内置节流防高频请求）。 */
export async function syncSmartToolsHistoryNow(options?: { force?: boolean }) {
    if (suspended) return;
    if (!options?.force && Date.now() - lastSmartToolsPullAt < SMART_TOOLS_PULL_THROTTLE_MS) return;
    try {
        await syncSmartToolsHistoryDomain();
    } catch {
        /* 离线或旧版服务端无此接口时静默，保留本地数据 */
    }
}

/**
 * 启动同步。**必须在 `applyUserStorageScope()` 之后调用**（它要读的就是切换后的那份存储），
 * 且在服务端渠道水合 / 团队默认套用**之前**完成 config 域恢复，让后续步骤能覆盖它。
 */
export async function startUserDataSync() {
    if (started) return;
    started = true;
    suspended = true;
    try {
        // allSettled：某个域失败（老版本服务端没有对应接口 / 离线）不该连累其他域的水合
        await Promise.allSettled([
            syncConfigDomain(),
            syncNodeQuickToolsDomain(),
            syncAssetDomain(),
            syncAssetGroupsDomain(),
            syncAgentThreadDomain(),
            syncWorkflowTemplatesDomain(),
            syncSmartToolsHistoryDomain(),
            syncWorkbenchDomain("image"),
            syncWorkbenchDomain("video"),
        ]);
    } catch {
        /* 服务端不可用（老版本 / 离线）时静默：本地数据照常可用 */
    }
    suspended = false;

    // config：配置里任何改动都值得同步（渠道、默认模型、生图参数…）
    unsubscribers.push(
        useConfigStore.subscribe((state, prev) => {
            if (state.config === prev.config) return;
            scheduleUpload("config", async () => saveUserData("config", useConfigStore.getState().config));
        }),
    );
    unsubscribers.push(
        subscribeQuickToolsChange((source) => {
            if (source !== "local") return;
            scheduleUpload("node-quick-tools", async () => saveUserData("node-quick-tools", exportQuickToolsMap()));
        }),
    );
    // 资产：本机增删改 → 只上传「变化的那些记录」。
    // 删除体现在 store.deletedIds（墓碑）上，所以 assets 与 deletedIds 任一变化都要传。
    const uploadAssets = async () => saveAssetRecords(localAssetRecords());
    unsubscribers.push(
        useAssetStore.subscribe((state, prev) => {
            if (state.assets === prev.assets && state.deletedIds === prev.deletedIds) return;
            scheduleUpload("assets", uploadAssets, () => retryAssets.retry(uploadAssets));
        }),
    );
    // 资产分组：groups 或分组墓碑变化 → 全量回传记录（服务端按记录 upsert，只吃比自己新的）。
    // 与资产库分开一条通道（`/api/user-asset-groups`），别再混进整份快照。
    const uploadGroups = async () => {
        const state = useAssetStore.getState();
        await saveAssetGroupRecords(localGroupRecords(state.groups || [], state.deletedGroupIds || {}));
    };
    unsubscribers.push(
        useAssetStore.subscribe((state, prev) => {
            if (state.groups === prev.groups && state.deletedGroupIds === prev.deletedGroupIds) return;
            // 防抖键与 API 域分开命名，避免和旧的快照域 `asset-groups` 混淆（那个只剩迁移读）。
            scheduleUpload("asset-groups-records", uploadGroups, () => retryGroups.retry(uploadGroups));
        }),
    );
    // 工作台历史是逐条写 localforage 的，没有 store 事件 —— 由 store 模块主动通知。
    unsubscribers.push(
        subscribeWorkbenchLogChange((kind) => {
            const domain = kind === "video" ? "video-workbench" : "image-workbench";
            scheduleUpload(domain, async () => saveUserData(domain, await exportWorkbenchLogs(kind)));
        }),
    );
    // 工作流模板：本机增删 → 上传全量本地记录（服务端按记录 upsert，只吃比自己新的）。
    unsubscribers.push(
        subscribeTemplateChanges(() => {
            scheduleUpload("workflow-templates", async () => saveWorkflowTemplateRecords(localTemplateRecords()));
        }),
    );
    // 智能工具历史：本机完成任务 / 单条删除 / 清空 → 防抖回传（含墓碑 + 失败指数退避重试）。
    const uploadSmartTools = async () => {
        const snap = await readSmartToolsHistorySnapshot();
        await saveSmartToolsHistoryRecords(toSmartToolsSyncRecords(snap.records, snap.tombstones));
    };
    unsubscribers.push(
        subscribeSmartToolsHistoryChange(() => {
            scheduleUpload("smart-tools-history", uploadSmartTools, () => retrySmartTools.retry(uploadSmartTools));
        }),
    );
    // Agent 对话线程：本机对话落盘 / 删除 / 重命名 / 置顶 → 按脏 id 增量防抖回传（含墓碑 + 失败重试），
    // 避免过去只在水合首刷上传一次导致跨设备/换域名/清缓存后刚聊完的记录丢失。
    unsubscribers.push(
        subscribeWebThreadsChange((changedIds) => {
            changedIds.forEach((id) => dirtyAgentThreadIds.add(id));
            scheduleUpload("agent-threads", uploadDirtyAgentThreads, () => retryAgentThreads.retry(uploadDirtyAgentThreads));
        }),
    );
    // 页面切后台/即将关闭时若有尚未发出的脏线程，立即尝试刷出，减少防抖窗口内关闭丢同步的概率。
    const onVisibilityHide = () => {
        if (document.visibilityState !== "hidden" || suspended || !dirtyAgentThreadIds.size) return;
        const pendingTimer = timers.get("agent-threads");
        if (pendingTimer) {
            window.clearTimeout(pendingTimer);
            timers.delete("agent-threads");
        }
        void uploadDirtyAgentThreads().catch(() => retryAgentThreads.retry(uploadDirtyAgentThreads));
    };
    document.addEventListener("visibilitychange", onVisibilityHide);
    unsubscribers.push(() => document.removeEventListener("visibilitychange", onVisibilityHide));
}

/** 登出时停止同步（下次登录重新 start；`started` 由调用方保证只 start 一次）。 */
export function stopUserDataSync() {
    unsubscribers.splice(0).forEach((off) => off());
    timers.forEach((timer) => window.clearTimeout(timer));
    timers.clear();
    retryAssets.cancel();
    retryGroups.cancel();
    retrySmartTools.cancel();
    retryAgentThreads.cancel();
    dirtyAgentThreadIds.clear();
    lastSmartToolsPullAt = 0;
    useSmartToolsStore.getState().resetForLogout();
    useAgentStore.getState().resetForLogout();
    notifyQuickToolsChange("sync");
    suspended = true;
    started = false;
}

/** 供排查用：当前是否处于「水合中、不上传」状态。 */
export function isUserDataSyncSuspended() {
    return suspended;
}

export const USER_DATA_STORE_KEYS = { CONFIG_STORE_KEY, ASSET_STORE_KEY };

// 让 workbench 页面「写历史后触发同步」的调用点更顺手：这里 re-export 一次。
export { notifyWorkbenchLogChange };
