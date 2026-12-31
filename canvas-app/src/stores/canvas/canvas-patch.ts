import type { CanvasAssistantSession, CanvasConnection, CanvasNodeData, ViewportTransform } from "@/types/canvas";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";

export type CanvasDocOp =
    | { t: "node.upsert"; id: string; node: CanvasNodeData }
    | { t: "node.patch"; id: string; set?: Record<string, unknown>; unset?: string[] }
    | { t: "node.meta"; id: string; set?: Record<string, unknown>; unset?: string[] }
    | { t: "node.del"; id: string }
    | { t: "conn.upsert"; id: string; conn: CanvasConnection }
    | { t: "conn.del"; id: string }
    | { t: "chat.upsert"; id: string; session: CanvasAssistantSession }
    | { t: "chat.del"; id: string }
    | { t: "meta.set"; set?: Record<string, unknown>; unset?: string[] };

const DOC_META_KEYS = ["activeChatId", "backgroundMode", "showImageInfo", "viewport"] as const;

function shallowValueEqual(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true;
    if (a == null || b == null || typeof a !== "object" || typeof b !== "object") return false;
    try {
        return JSON.stringify(a) === JSON.stringify(b);
    } catch {
        return false;
    }
}

function diffFlatObject(
    prev: Record<string, unknown>,
    next: Record<string, unknown>,
    ignoreKeys?: Set<string>,
): { set?: Record<string, unknown>; unset?: string[] } | null {
    const set: Record<string, unknown> = {};
    const unset: string[] = [];
    for (const key of Object.keys(next)) {
        if (ignoreKeys?.has(key)) continue;
        const nv = next[key];
        const pv = prev[key];
        if (nv === undefined) continue;
        if (!shallowValueEqual(pv, nv)) set[key] = nv;
    }
    for (const key of Object.keys(prev)) {
        if (ignoreKeys?.has(key)) continue;
        if (prev[key] !== undefined && (!Object.prototype.hasOwnProperty.call(next, key) || next[key] === undefined)) {
            unset.push(key);
        }
    }
    const hasSet = Object.keys(set).length > 0;
    const hasUnset = unset.length > 0;
    if (!hasSet && !hasUnset) return null;
    return { ...(hasSet ? { set } : {}), ...(hasUnset ? { unset } : {}) };
}

const NODE_IGNORE_KEYS = new Set(["id", "metadata"]);

/**
 * 利用不可变引用相等 O(1) 跳过未变元素，将两个 CanvasProject 快照差分出紧凑的 ops 数组。
 */
export function diffProjectOps(
    prev: CanvasProject,
    next: CanvasProject,
    viewportOverride?: ViewportTransform,
): CanvasDocOp[] {
    const ops: CanvasDocOp[] = [];

    // 1. nodes
    if (prev.nodes !== next.nodes) {
        const prevMap = new Map<string, CanvasNodeData>();
        for (const n of prev.nodes || []) prevMap.set(n.id, n);
        const nextIds = new Set<string>();
        for (const n of next.nodes || []) {
            nextIds.add(n.id);
            const p = prevMap.get(n.id);
            if (!p) {
                ops.push({ t: "node.upsert", id: n.id, node: n });
                continue;
            }
            if (p === n) continue;
            const topDiff = diffFlatObject(
                p as unknown as Record<string, unknown>,
                n as unknown as Record<string, unknown>,
                NODE_IGNORE_KEYS,
            );
            if (topDiff) ops.push({ t: "node.patch", id: n.id, ...topDiff });
            if (p.metadata !== n.metadata) {
                const metaDiff = diffFlatObject(
                    (p.metadata || {}) as unknown as Record<string, unknown>,
                    (n.metadata || {}) as unknown as Record<string, unknown>,
                );
                if (metaDiff) ops.push({ t: "node.meta", id: n.id, ...metaDiff });
            }
        }
        for (const p of prev.nodes || []) {
            if (!nextIds.has(p.id)) ops.push({ t: "node.del", id: p.id });
        }
    }

    // 2. connections
    if (prev.connections !== next.connections) {
        const prevMap = new Map<string, CanvasConnection>();
        for (const c of prev.connections || []) prevMap.set(c.id, c);
        const nextIds = new Set<string>();
        for (const c of next.connections || []) {
            nextIds.add(c.id);
            const p = prevMap.get(c.id);
            if (p === c) continue;
            if (!p || !shallowValueEqual(p, c)) ops.push({ t: "conn.upsert", id: c.id, conn: c });
        }
        for (const p of prev.connections || []) {
            if (!nextIds.has(p.id)) ops.push({ t: "conn.del", id: p.id });
        }
    }

    // 3. chatSessions
    if (prev.chatSessions !== next.chatSessions) {
        const prevMap = new Map<string, CanvasAssistantSession>();
        for (const s of prev.chatSessions || []) prevMap.set(s.id, s);
        const nextIds = new Set<string>();
        for (const s of next.chatSessions || []) {
            nextIds.add(s.id);
            const p = prevMap.get(s.id);
            if (p === s) continue;
            if (!p || !shallowValueEqual(p, s)) ops.push({ t: "chat.upsert", id: s.id, session: s });
        }
        for (const p of prev.chatSessions || []) {
            if (!nextIds.has(p.id)) ops.push({ t: "chat.del", id: p.id });
        }
    }

    // 4. doc-level meta
    const metaSet: Record<string, unknown> = {};
    for (const key of DOC_META_KEYS) {
        const pv = prev[key];
        const nv = key === "viewport" && viewportOverride ? viewportOverride : next[key];
        if (!shallowValueEqual(pv, nv)) metaSet[key] = nv;
    }
    if (Object.keys(metaSet).length > 0) ops.push({ t: "meta.set", set: metaSet });

    return ops;
}

/**
 * 将服务端 rebase 返回的远端 ops 增量合入本地内存项目快照（不动本地未冲突修改）。
 */
export function applyOpsToProject(project: CanvasProject, ops: CanvasDocOp[]): CanvasProject {
    if (!ops.length) return project;
    let nodes: CanvasNodeData[] = project.nodes || [];
    let nodesDirty = false;
    let connections: CanvasConnection[] = project.connections || [];
    let connectionsDirty = false;
    let chatSessions: CanvasAssistantSession[] = project.chatSessions || [];
    let chatSessionsDirty = false;
    const patchMeta: Record<string, unknown> = {};
    const getNodes = () => {
        if (!nodesDirty) {
            nodes = [...nodes];
            nodesDirty = true;
        }
        return nodes;
    };
    const getConns = () => {
        if (!connectionsDirty) {
            connections = [...connections];
            connectionsDirty = true;
        }
        return connections;
    };
    const getChats = () => {
        if (!chatSessionsDirty) {
            chatSessions = [...chatSessions];
            chatSessionsDirty = true;
        }
        return chatSessions;
    };

    for (const op of ops) {
        switch (op.t) {
            case "node.upsert": {
                const list = getNodes();
                const idx = list.findIndex((n) => n.id === op.id);
                if (idx >= 0) list[idx] = op.node;
                else list.push(op.node);
                break;
            }
            case "node.patch": {
                const list = getNodes();
                const idx = list.findIndex((n) => n.id === op.id);
                if (idx < 0) break;
                const next = { ...list[idx] } as Record<string, unknown>;
                if (op.set) Object.assign(next, op.set);
                if (op.unset) for (const k of op.unset) delete next[k];
                next.id = op.id;
                list[idx] = next as CanvasNodeData;
                break;
            }
            case "node.meta": {
                const list = getNodes();
                const idx = list.findIndex((n) => n.id === op.id);
                if (idx < 0) break;
                const prev = list[idx];
                const meta = { ...(prev.metadata || {}) } as Record<string, unknown>;
                if (op.set) Object.assign(meta, op.set);
                if (op.unset) for (const k of op.unset) delete meta[k];
                list[idx] = { ...prev, metadata: meta as CanvasNodeData["metadata"] };
                break;
            }
            case "node.del": {
                const list = getNodes();
                const idx = list.findIndex((n) => n.id === op.id);
                if (idx >= 0) list.splice(idx, 1);
                break;
            }
            case "conn.upsert": {
                const list = getConns();
                const idx = list.findIndex((c) => c.id === op.id);
                if (idx >= 0) list[idx] = op.conn;
                else list.push(op.conn);
                break;
            }
            case "conn.del": {
                const list = getConns();
                const idx = list.findIndex((c) => c.id === op.id);
                if (idx >= 0) list.splice(idx, 1);
                break;
            }
            case "chat.upsert": {
                const list = getChats();
                const idx = list.findIndex((s) => s.id === op.id);
                if (idx >= 0) list[idx] = op.session;
                else list.push(op.session);
                break;
            }
            case "chat.del": {
                const list = getChats();
                const idx = list.findIndex((s) => s.id === op.id);
                if (idx >= 0) list.splice(idx, 1);
                break;
            }
            case "meta.set": {
                if (op.set) Object.assign(patchMeta, op.set);
                break;
            }
        }
    }

    return {
        ...project,
        ...patchMeta,
        ...(nodesDirty ? { nodes, nodeCount: nodes.length } : {}),
        ...(connectionsDirty ? { connections, connectionCount: connections.length } : {}),
        ...(chatSessionsDirty ? { chatSessions } : {}),
    };
}
