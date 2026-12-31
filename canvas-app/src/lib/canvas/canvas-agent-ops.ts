import { nanoid } from "nanoid";

import i18n from "@/i18n";
import { BATCH_GRID_GAP, BATCH_MAX_COLUMNS, batchCellSize } from "@/lib/canvas/canvas-batch-flatten";
import { getNodeSpec, isRegisteredNodeType } from "@/lib/canvas/node-registry";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata, type CanvasNodeTypeId, type ViewportTransform } from "@/types/canvas";

export type CanvasAgentOp =
    | { type: "add_node"; id?: string; nodeType?: CanvasNodeTypeId; title?: string; position?: { x: number; y: number }; x?: number; y?: number; width?: number; height?: number; metadata?: CanvasNodeMetadata }
    | { type: "update_node"; id: string; patch?: Partial<CanvasNodeData>; metadata?: CanvasNodeMetadata }
    | { type: "delete_node"; id?: string; ids?: string[]; nodeType?: CanvasNodeTypeId }
    | { type: "delete_connections"; id?: string; ids?: string[]; all?: boolean }
    | { type: "connect_nodes"; id?: string; fromNodeId: string; toNodeId: string }
    | { type: "group_nodes"; id?: string; nodeIds: string[]; title?: string }
    | { type: "align_nodes"; nodeIds?: string[]; columns?: number; gap?: number }
    | { type: "set_viewport"; viewport: ViewportTransform }
    | { type: "select_nodes"; ids: string[] }
    | { type: "run_generation"; nodeId: string; mode?: "text" | "image" | "video" | "audio"; prompt?: string };

export type CanvasAgentSnapshot = {
    projectId: string;
    title: string;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    selectedNodeIds: string[];
    viewport: ViewportTransform;
};

export function summarizeCanvasAgentOps(ops?: CanvasAgentOp[]) {
    const counts = (Array.isArray(ops) ? ops : []).reduce<Record<string, number>>((acc, op) => {
        if (!op?.type) return acc;
        acc[op.type] = (acc[op.type] || 0) + 1;
        return acc;
    }, {});
    return Object.entries(counts)
        .map(([type, count]) => `${opLabel(type)} ${count}`)
        .join("，");
}

export function applyCanvasAgentOps(snapshot: CanvasAgentSnapshot, ops?: CanvasAgentOp[]) {
    let nodes = snapshot.nodes;
    let connections = snapshot.connections;
    let selectedNodeIds = snapshot.selectedNodeIds;
    let viewport = snapshot.viewport;

    (Array.isArray(ops) ? ops : []).forEach((op, index) => {
        if (!op?.type) return;
        if (op.type === "add_node") {
            const nodeType = op.nodeType && isRegisteredNodeType(op.nodeType) ? op.nodeType : CanvasNodeType.Text;
            const spec = getNodeSpec(nodeType);
            const node: CanvasNodeData = {
                id: op.id || `${nodeType}-${Date.now()}-${index}`,
                type: nodeType,
                title: op.title || spec.title,
                position: op.position || { x: op.x ?? index * 36, y: op.y ?? index * 36 },
                width: op.width || spec.width,
                height: op.height || spec.height,
                metadata: { ...spec.metadata, ...op.metadata },
            };
            nodes = [...nodes, node];
            selectedNodeIds = [node.id];
        }
        if (op.type === "update_node") {
            if (!op.id) return;
            nodes = nodes.map((node) => (node.id === op.id ? { ...node, ...op.patch, metadata: { ...node.metadata, ...op.patch?.metadata, ...op.metadata } } : node));
        }
        if (op.type === "delete_node") {
            const ids = new Set(op.ids || (op.id ? [op.id] : op.nodeType ? nodes.filter((node) => node.type === op.nodeType).map((node) => node.id) : []));
            nodes = nodes.filter((node) => !ids.has(node.id));
            connections = connections.filter((conn) => !ids.has(conn.fromNodeId) && !ids.has(conn.toNodeId));
            selectedNodeIds = selectedNodeIds.filter((id) => !ids.has(id));
        }
        if (op.type === "delete_connections") {
            const ids = new Set(op.ids || (op.id ? [op.id] : []));
            connections = op.all ? [] : connections.filter((conn) => !ids.has(conn.id));
        }
        if (op.type === "connect_nodes") {
            if (!op.fromNodeId || !op.toNodeId) return;
            const exists = connections.some((conn) => conn.fromNodeId === op.fromNodeId && conn.toNodeId === op.toNodeId);
            const hasNodes = nodes.some((node) => node.id === op.fromNodeId) && nodes.some((node) => node.id === op.toNodeId);
            if (!exists && hasNodes) connections = [...connections, { id: op.id || nanoid(), fromNodeId: op.fromNodeId, toNodeId: op.toNodeId }];
        }
        if (op.type === "group_nodes") {
            const targetIds = new Set(Array.isArray(op.nodeIds) ? op.nodeIds : []);
            const members = nodes.filter((node) => targetIds.has(node.id) && node.type !== CanvasNodeType.Group);
            if (members.length) {
                const minX = Math.min(...members.map((node) => node.position.x));
                const minY = Math.min(...members.map((node) => node.position.y));
                const maxX = Math.max(...members.map((node) => node.position.x + (node.width || 300)));
                const maxY = Math.max(...members.map((node) => node.position.y + (node.height || 240)));
                const padding = 32;
                const spec = getNodeSpec(CanvasNodeType.Group);
                const groupId = op.id || `group-${Date.now()}-${index}`;
                const groupNode: CanvasNodeData = {
                    id: groupId,
                    type: CanvasNodeType.Group,
                    title: op.title || spec.title,
                    position: { x: Math.round(minX - padding), y: Math.round(minY - padding) },
                    width: Math.round(maxX - minX + padding * 2),
                    height: Math.round(maxY - minY + padding * 2),
                    metadata: { ...spec.metadata },
                };
                const memberIdSet = new Set(members.map((node) => node.id));
                nodes = [
                    ...nodes.map((node) => (memberIdSet.has(node.id) ? { ...node, metadata: { ...node.metadata, groupId } } : node)),
                    groupNode,
                ];
                selectedNodeIds = [groupId];
            }
        }
        if (op.type === "align_nodes") {
            const explicitIds = Array.isArray(op.nodeIds) && op.nodeIds.length ? new Set(op.nodeIds) : null;
            const targets = nodes.filter((node) => (explicitIds ? explicitIds.has(node.id) : !node.metadata?.groupId));
            if (targets.length > 1) {
                const columns = Math.max(1, Math.min(8, Math.floor(Number(op.columns)) || BATCH_MAX_COLUMNS));
                const gap = Math.max(16, Math.min(160, Math.floor(Number(op.gap)) || 40));
                const startX = Math.min(...targets.map((node) => node.position.x));
                const startY = Math.min(...targets.map((node) => node.position.y));
                const deltas = new Map<string, { dx: number; dy: number }>();
                const nextPos = new Map<string, { x: number; y: number }>();
                let cursorX = startX;
                let cursorY = startY;
                let rowHeight = 0;
                targets.forEach((node, idx) => {
                    const nx = Math.round(cursorX);
                    const ny = Math.round(cursorY);
                    nextPos.set(node.id, { x: nx, y: ny });
                    if (node.type === CanvasNodeType.Group) {
                        deltas.set(node.id, { dx: nx - node.position.x, dy: ny - node.position.y });
                    }
                    cursorX += (node.width || 300) + gap;
                    rowHeight = Math.max(rowHeight, node.height || 240);
                    if ((idx + 1) % columns === 0) {
                        cursorX = startX;
                        cursorY += rowHeight + gap;
                        rowHeight = 0;
                    }
                });
                nodes = nodes.map((node) => {
                    const direct = nextPos.get(node.id);
                    if (direct) return { ...node, position: direct };
                    const groupDelta = node.metadata?.groupId ? deltas.get(node.metadata.groupId) : undefined;
                    if (groupDelta) return { ...node, position: { x: Math.round(node.position.x + groupDelta.dx), y: Math.round(node.position.y + groupDelta.dy) } };
                    return node;
                });
            }
        }
        if (op.type === "set_viewport" && op.viewport) viewport = op.viewport;
        if (op.type === "select_nodes") selectedNodeIds = (op.ids || []).filter((id) => nodes.some((node) => node.id === id));
    });

    return { ...snapshot, nodes, connections, selectedNodeIds, viewport };
}

function opLabel(type: string) {
    return i18n.t(`canvas.agentOps.${type}`, { defaultValue: type });
}

/** 批次与既有内容之间的横向间距，与生成管线摆放产物的偏移一致（project.tsx 的 `parentConfig.width + 96`）。 */
const AGENT_BATCH_SIDE_GAP = 96;

type AgentAddNodeOp = Extract<CanvasAgentOp, { type: "add_node" }>;

/**
 * 一个新建节点在网格里占的「盒子」：
 * - `width`/`height`：节点自身的框。图片节点按 `metadata.size` 的比例预置，出图时生成管线走
 *   `fitNodeSize(图, cell)`（project.tsx 的 image 分支）**只会缩不会涨**，所以格子一开始就是安全上界；
 * - `spanWidth`/`spanHeight`：再算上 `count > 1` 时管线就地摊开的整片格子（`batchGridLayout`），
 *   网格按它推进才不会压到邻居 —— 画布默认张数被调到 3 时，按单格推进必然重叠。
 */
function agentNodeSpan(op: AgentAddNodeOp) {
    // 按 ops 里写的 nodeType 判断，不按注册表解析后的类型 —— 注册表要等前端启动才填充，
    // 纯函数用例里跑的是裸值；真实链路进来的 ops 已由调用方把生图节点规范成 image。
    const isImageNode = op.nodeType === CanvasNodeType.Image;
    const spec = getNodeSpec(op.nodeType && isRegisteredNodeType(op.nodeType) ? op.nodeType : CanvasNodeType.Text);
    if (!isImageNode) {
        const width = Math.round(op.width || spec.width);
        const height = Math.round(op.height || spec.height);
        return { width, height, spanWidth: width, spanHeight: height };
    }
    const cell = batchCellSize(op.metadata?.size);
    const width = Math.round(op.width || cell.width);
    const height = Math.round(op.height || cell.height);
    const count = Math.max(1, Math.floor(Number(op.metadata?.count) || 1));
    const columns = Math.min(count, BATCH_MAX_COLUMNS);
    const rows = Math.ceil(count / columns);
    return {
        width,
        height,
        spanWidth: columns * width + (columns - 1) * BATCH_GRID_GAP,
        spanHeight: rows * height + (rows - 1) * BATCH_GRID_GAP,
    };
}

/**
 * 把同批次里「模型没给位置」的 add_node 摊成网格（画布模型链专用）。
 *
 * 为什么不改 `applyCanvasAgentOps` 里 `index * 36` 那条兜底：那份纯函数行为桥接与历史调用共用，
 * 而 36px 相对默认 340×240 的节点本来就是「叠在一起」——10 张批量建完看着只有 1 张。
 * 排布规则：从左到右、每 `BATCH_MAX_COLUMNS` 个换行，整批落在既有内容右侧的空白区；
 * 已经显式给了 position（或 x/y）的节点一概不动，模型想强调某张仍然可以自己摆。
 *
 * 就地改写 ops（与调用方补 id、修 nodeId 的风格一致），返回被摆位的节点数。
 */
export function layoutAgentBatchPositions(ops: CanvasAgentOp[], existingNodes: CanvasNodeData[]): number {
    // 生图源节点强制进网格（2026-10-29 实测：模型给 add_node 塞了 639×960 的 width/height，
    // 布局按它排出 657 的间距，生成管线落图又把节点缩成 fitNodeSize 的 135×240——
    // 135 的小卡按 657 的间距摊满一屏）。生成节点的最终位置/尺寸都由管线决定
    // （空图片节点原位/网格 + fitNodeSize 按图适配），模型给的 position/width/height 在生成后
    // 毫无意义，只会把格子间距撑爆；「强调某张」的诉求由 agent:focus-node 聚焦承担。
    // 非图片节点维持原行为：显式给了位置的一概不动。
    const pending: AgentAddNodeOp[] = [];
    for (const op of ops) {
        if (op.type !== "add_node") continue;
        if (op.nodeType === CanvasNodeType.Image) {
            delete op.position;
            delete op.x;
            delete op.y;
            delete op.width;
            delete op.height;
            pending.push(op);
        } else if (!op.position && op.x === undefined && op.y === undefined) {
            pending.push(op);
        }
    }
    if (!pending.length) return 0;
    const origin = existingNodes.length
        ? {
              x: Math.min(...existingNodes.map((node) => node.position.x)),
              y: Math.max(...existingNodes.map((node) => node.position.y + (node.height || 240))) + AGENT_BATCH_SIDE_GAP,
          }
        : { x: 0, y: 0 };
    const spans = pending.map(agentNodeSpan);
    let x = origin.x;
    let y = origin.y;
    let rowHeight = 0;
    pending.forEach((op, index) => {
        const span = spans[index];
        op.position = { x: Math.round(x), y: Math.round(y) };
        if (op.width === undefined) op.width = span.width;
        if (op.height === undefined) op.height = span.height;
        x += span.spanWidth + BATCH_GRID_GAP;
        rowHeight = Math.max(rowHeight, span.spanHeight);
        if ((index + 1) % BATCH_MAX_COLUMNS === 0) {
            x = origin.x;
            y += rowHeight + BATCH_GRID_GAP;
            rowHeight = 0;
        }
    });
    return pending.length;
}
