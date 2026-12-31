import localforage from "localforage";

import { BUILTIN_SKILLS } from "@/lib/agent/builtin-skills";
import { scopedKey } from "@/lib/storage-scope";
import { normalizeMemoryMap, serializeMemoryMap, type MemoryMap, type ProjectMemoryEntry } from "@/lib/agent/agent-memory-merge";

/**
 * 专属 Agent 的项目记忆与技能包（借鉴 ZCode「skills + AGENTS.md 项目约定」）：
 * - 项目记忆：每个画布项目一份约定（品牌色、风格偏好、角色设定等），组装系统提示时注入，
 *   Agent 可经 save_project_memory 工具增改（走确认门控）——让 Agent 越用越懂这个项目。
 * - 技能包：可复用的流程知识（如「IP 三视图流程」），按需 load_skill 注入，不占系统提示常驻空间。
 * 都存 localforage / IndexedDB，键走 scopedKey 按用户隔离（与线程历史同一策略）。
 *
 * 存储 v2（2026-10-25，跨设备同步）：Record<projectId, { entries, updatedAt }> —— 按项目桶 LWW
 * 合并（语义见 agent-memory-merge.ts）；任何写路径（含删空）都 bump 桶 updatedAt，删除因此能传播。
 * 同步链路：agent-memory-sync.ts（登录 pull→merge→落库 + 本地写 2.5s 防抖 push 到 /api/user-data/agent-memory）。
 */
export const AGENT_MEMORY_KEY = "infinite-canvas:agent-project-memory";
export const AGENT_SKILLS_KEY = "infinite-canvas:agent-skills";

const MEMORY_MAX_CHARS = 4000;
const MEMORY_MAX_PROJECTS = 50;
export const SKILL_MAX_CHARS = 8000;
export const SKILL_MAX_ITEMS = 30;

/**
 * 记忆来源（想法创意#2 / Chief 拍板）：save_project_memory 落库时由运行时带上，
 * 记忆列表据此展示「从哪轮对话来」。turnText 只截提示词片段，不存全文。
 */
export type ProjectMemorySource = { threadId?: string; turnText?: string };
/**
 * 项目记忆按条存储（单条可看/改/删，注入时按 updatedAt 拼回一段）。
 * 工具契约不变：模型仍发整段 markdown，saveProjectMemory 落库时按行拆条——
 * 内容与旧条目一致的行沿用原 id/createdAt（幂等保存不换 id），新行建新条目，消失的行删除。
 */
export type ProjectMemoryRecord = ProjectMemoryEntry;
export type SkillRecord = {
    name: string;
    description?: string;
    content: string;
    updatedAt: number;
    builtin?: boolean;
    category?: import("@/lib/agent/builtin-skills").SkillCategory;
    coverUrl?: string;
    sampleImages?: string[];
    steps?: string[];
    source?: string;
    badge?: "official" | "stable" | "creator";
    files?: Array<{ path: string; content: string }>;
};

function memoryStorageKey() {
    return scopedKey(AGENT_MEMORY_KEY);
}

function skillsStorageKey() {
    return scopedKey(AGENT_SKILLS_KEY);
}

async function loadProjectMemoryMap(): Promise<MemoryMap> {
    const raw = await localforage.getItem<unknown>(memoryStorageKey());
    return normalizeMemoryMap(raw);
}

/** 桶级容量淘汰（最久未更新项目先掉）后落盘；bumpProjectId 给写路径统一盖时间戳用。 */
async function persistProjectMemoryMap(map: MemoryMap, bumpProjectId?: string): Promise<void> {
    if (bumpProjectId && map[bumpProjectId]) map[bumpProjectId].updatedAt = Date.now();
    const ranked = Object.entries(map)
        .map(([projectIdKey, bucket]) => ({ projectIdKey, updatedAt: bucket.updatedAt || 0 }))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, MEMORY_MAX_PROJECTS);
    const next: MemoryMap = {};
    for (const entry of ranked) next[entry.projectIdKey] = map[entry.projectIdKey];
    await localforage.setItem(memoryStorageKey(), serializeMemoryMap(next));
    notifyMemoryWrite();
}

// ── 跨设备同步的接缝（agent-memory-sync.ts 消费；writeRaw 不触发通知，防回环） ──
type MemoryWriteListener = () => void;
const memoryWriteListeners = new Set<MemoryWriteListener>();

/** 本地任何写盘后触发（save/delete/update/append），同步层据此防抖 push。 */
export function onMemoryWrite(listener: MemoryWriteListener): () => void {
    memoryWriteListeners.add(listener);
    return () => memoryWriteListeners.delete(listener);
}

function notifyMemoryWrite() {
    for (const listener of [...memoryWriteListeners]) {
        try {
            listener();
        } catch {
            /* 旁路消费者异常不阻塞主流程 */
        }
    }
}

/** 同步层专用：整 map 落盘（v2 形态），不触发写通知（pull-merge 回写不该再 push）。 */
export async function writeRawMemoryMap(map: MemoryMap): Promise<void> {
    await localforage.setItem(memoryStorageKey(), serializeMemoryMap(map));
}

export async function loadRawMemoryMap(): Promise<MemoryMap> {
    return loadProjectMemoryMap();
}

export async function loadProjectMemoryRecords(projectId: string): Promise<ProjectMemoryRecord[]> {
    const map = await loadProjectMemoryMap();
    return (map[projectId]?.entries || []).slice().sort((a, b) => a.createdAt - b.createdAt);
}

/** 记忆列表单条删除：删掉后下一次 buildMemoryPromptSection 自然不再注入。 */
export async function deleteProjectMemoryEntry(projectId: string, id: string): Promise<void> {
    const map = await loadProjectMemoryMap();
    const bucket = map[projectId];
    if (!bucket) return;
    bucket.entries = bucket.entries.filter((entry) => entry.id !== id);
    await persistProjectMemoryMap(map, projectId);
}

/** 记忆列表单条编辑：只改该条内容，updatedAt 刷新，来源保留。 */
export async function updateProjectMemoryEntry(projectId: string, id: string, content: string): Promise<void> {
    const trimmed = content.trim().slice(0, 1000);
    const map = await loadProjectMemoryMap();
    const bucket = map[projectId];
    if (!bucket) return;
    if (trimmed) {
        bucket.entries = bucket.entries.map((entry) => (entry.id === id ? { ...entry, content: trimmed, updatedAt: Date.now() } : entry));
    } else {
        bucket.entries = bucket.entries.filter((entry) => entry.id !== id);
    }
    await persistProjectMemoryMap(map, projectId);
}

export async function loadProjectMemory(projectId: string): Promise<string> {
    const entries = await loadProjectMemoryRecords(projectId);
    return entries.map((entry) => entry.content).join("\n");
}

export async function saveProjectMemory(projectId: string, content: string, source?: ProjectMemorySource): Promise<void> {
    const trimmed = content.trim().slice(0, MEMORY_MAX_CHARS);
    const map = await loadProjectMemoryMap();
    if (!trimmed) {
        // 空内容 = 清除该项目的记忆（与旧语义一致）。桶保留（entries 清空 + bump），删除才能跨设备传播。
        map[projectId] = { entries: [], updatedAt: Date.now() };
    } else {
        // 整段按行拆条：与既有条目内容相同 → 沿用原 id/createdAt/source（幂等）；
        // 新行 → 新条目带本次来源；消失的行 → 删除。
        const now = Date.now();
        const lines = trimmed.split(/\n+/).map((line) => line.trim()).filter(Boolean).slice(0, 50);
        const existing = map[projectId]?.entries || [];
        const byContent = new Map(existing.map((entry) => [entry.content, entry]));
        const usedIds = new Set<string>();
        const next: ProjectMemoryRecord[] = lines.map((line) => {
            const hit = byContent.get(line);
            if (hit && !usedIds.has(hit.id)) {
                usedIds.add(hit.id);
                return hit;
            }
            return { id: `mem-${now}-${Math.random().toString(36).slice(2, 8)}`, projectId, content: line, createdAt: now, updatedAt: now, source };
        });
        map[projectId] = { entries: next, updatedAt: now };
    }
    await persistProjectMemoryMap(map, projectId);
}

/**
 * 自动提炼的落库口：幂等追加**单条**记忆（内容与既有条目相同则跳过，不重复）。
 * saveProjectMemory 是「整段替换」语义（消失的行删除）——直接传单条会把项目记忆清成只剩一条，
 * 所以这里先拼上既有全量再落库；整段超 4000 字时从最旧条目开始淘汰。
 * 返回是否真的新增（false = 重复或无效，调用方据此决定要不要提示）。
 */
export async function appendProjectMemory(projectId: string, line: string, source?: ProjectMemorySource): Promise<boolean> {
    if (!projectId) return false;
    const trimmed = line.trim().slice(0, 1000);
    if (!trimmed) return false;
    const entries = await loadProjectMemoryRecords(projectId);
    if (entries.some((entry) => entry.content === trimmed)) return false;
    const contents = entries.map((entry) => entry.content);
    contents.push(trimmed);
    let text = contents.join("\n");
    while (text.length > MEMORY_MAX_CHARS && contents.length > 1) {
        contents.shift();
        text = contents.join("\n");
    }
    await saveProjectMemory(projectId, text, source);
    return true;
}

/** 组装系统提示的记忆段落；无记忆返回空串，调用方直接拼接。 */
export async function buildMemoryPromptSection(projectId: string | null | undefined): Promise<string> {
    if (!projectId) return "";
    const content = await loadProjectMemory(projectId);
    if (!content) return "";
    return `\n\n## 项目记忆（此前对话中沉淀的本画布约定，回答与操作时优先遵循）\n${content}`;
}

/** 记忆列表展示用：带来源时间线的一段文字（「来自对话：…」，无来源标「手动/未知来源」）。 */
export function memorySourceLabel(entry: ProjectMemoryRecord): string | undefined {
    if (!entry.source) return undefined;
    const turn = (entry.source.turnText || "").trim();
    return turn ? turn.slice(0, 60) : undefined;
}

export async function listSkills(): Promise<SkillRecord[]> {
    return ((await localforage.getItem<SkillRecord[]>(skillsStorageKey())) || []).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 全量技能列表 = 内置技能（随软件分发，所有用户可见）+ 用户自建技能。
 * 同名时用户技能优先（允许用户自定义覆盖内置版内容）。
 */
export async function listAllSkills(): Promise<SkillRecord[]> {
    const userSkills = await listSkills();
    const builtinByName = new Map(BUILTIN_SKILLS.map((skill) => [skill.name, skill]));
    const userNames = new Set(userSkills.map((skill) => skill.name));
    const mergedUser = userSkills.map((skill) => {
        const base = builtinByName.get(skill.name);
        return {
            ...skill,
            description: skill.description || base?.description,
            category: skill.category || base?.category || "custom",
            coverUrl: skill.coverUrl || base?.coverUrl,
            sampleImages: skill.sampleImages || base?.sampleImages,
            steps: skill.steps || base?.steps,
            source: skill.source || base?.source,
            badge: skill.badge || base?.badge,
        } satisfies SkillRecord;
    });
    const builtins: SkillRecord[] = BUILTIN_SKILLS
        .filter((skill) => !userNames.has(skill.name))
        .map((skill) => ({
            name: skill.name,
            description: skill.description,
            content: skill.content,
            updatedAt: 0,
            builtin: true,
            category: skill.category,
            coverUrl: skill.coverUrl,
            sampleImages: skill.sampleImages,
            steps: skill.steps,
            source: skill.source,
            badge: skill.badge,
        }));
    return [...mergedUser, ...builtins].sort((a, b) => a.name.localeCompare(b.name));
}

export type SaveSkillMeta = {
    description?: string;
    category?: import("@/lib/agent/builtin-skills").SkillCategory;
    coverUrl?: string;
    /** 导入 `.skill` 压缩包时携带的附属文档文件树。 */
    files?: Array<{ path: string; content: string }>;
    /** 改名：同一次写入里移除旧名记录，避免先增后删时触发上限淘汰。 */
    renameFrom?: string;
};

export type SaveSkillResult = {
    /** 超出 SKILL_MAX_ITEMS 被淘汰的自建技能名（按 updatedAt 最旧优先）。 */
    evicted: string[];
    /** 正文超过 SKILL_MAX_CHARS、已被截断。 */
    truncated: boolean;
};

export async function saveSkill(name: string, content: string, meta?: SaveSkillMeta): Promise<SaveSkillResult> {
    const trimmedName = name.trim().slice(0, 40);
    const fullContent = content.trim();
    const trimmed = fullContent.slice(0, SKILL_MAX_CHARS);
    if (!trimmedName) throw new Error("skill_name_required");
    const skills = await listSkills();
    const renameFrom = trimmed && meta?.renameFrom && meta.renameFrom !== trimmedName ? meta.renameFrom : undefined;
    const existing =
        skills.find((skill) => skill.name === trimmedName) || (renameFrom ? skills.find((skill) => skill.name === renameFrom) : undefined);
    let next = skills.filter((skill) => skill.name !== trimmedName && skill.name !== renameFrom);
    if (trimmed) {
        const description = meta?.description !== undefined ? meta.description.trim().slice(0, 140) : existing?.description;
        const category = meta?.category ?? existing?.category ?? "custom";
        const coverUrl = meta?.coverUrl !== undefined ? meta.coverUrl.trim() : existing?.coverUrl;
        const files = meta?.files !== undefined ? meta.files : existing?.files;
        next.push({
            name: trimmedName,
            content: trimmed,
            updatedAt: Date.now(),
            ...(description ? { description } : {}),
            ...(category ? { category } : {}),
            ...(coverUrl ? { coverUrl } : {}),
            ...(files?.length ? { files } : {}),
        });
    }
    let evicted: string[] = [];
    if (next.length > SKILL_MAX_ITEMS) {
        // listSkills 按名字排序，淘汰必须另按 updatedAt 取最旧
        const evictedNames = new Set(
            [...next]
                .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
                .slice(0, next.length - SKILL_MAX_ITEMS)
                .map((skill) => skill.name),
        );
        evicted = [...evictedNames];
        next = next.filter((skill) => !evictedNames.has(skill.name));
    }
    await localforage.setItem(skillsStorageKey(), next);
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("agent:skills-changed"));
    }
    return { evicted, truncated: Boolean(trimmed) && fullContent.length > SKILL_MAX_CHARS };
}
