import { CanvasNodeType, type CanvasNodeData, type Position } from "@/types/canvas";

const DEFAULT_GAP = 28;

function rectOverlaps(
    ax: number,
    ay: number,
    aw: number,
    ah: number,
    bx: number,
    by: number,
    bw: number,
    bh: number,
    gap: number,
) {
    return ax < bx + bw + gap && ax + aw + gap > bx && ay < by + bh + gap && ay + ah + gap > by;
}

function collidableNodes(nodes: CanvasNodeData[], excludeIds?: Set<string>) {
    return nodes.filter((node) => {
        if (node.type === CanvasNodeType.Group) return false;
        if (excludeIds?.has(node.id)) return false;
        return true;
    });
}

/**
 * 为待摆放的矩形区域查找不与现有节点重叠的左上角坐标（以期望位置为起点按网格步长向外探测）。
 */
export function findNonOverlappingTopLeft(
    desiredTopLeft: Position,
    size: { width: number; height: number },
    existingNodes: CanvasNodeData[],
    options?: { gap?: number; excludeIds?: Set<string> },
): Position {
    const gap = options?.gap ?? DEFAULT_GAP;
    const width = Math.max(80, size.width);
    const height = Math.max(80, size.height);
    const obstacles = collidableNodes(existingNodes, options?.excludeIds);

    const hasCollision = (x: number, y: number) =>
        obstacles.some((node) =>
            rectOverlaps(x, y, width, height, node.position.x, node.position.y, node.width, node.height, gap),
        );

    if (!hasCollision(desiredTopLeft.x, desiredTopLeft.y)) {
        return desiredTopLeft;
    }

    const stepX = Math.round(width + gap);
    const stepY = Math.round(height + gap);

    // 优先向右下方与环形扩散探测最近空位，保证网格有序且远离已有卡
    for (let ring = 1; ring <= 14; ring += 1) {
        const candidates: Position[] = [];
        for (let dx = 0; dx <= ring; dx += 1) {
            const dy = ring - dx;
            candidates.push({ x: desiredTopLeft.x + dx * stepX, y: desiredTopLeft.y + dy * stepY });
            if (dy > 0) {
                candidates.push({ x: desiredTopLeft.x + dx * stepX, y: desiredTopLeft.y - dy * stepY });
            }
            if (dx > 0) {
                candidates.push({ x: desiredTopLeft.x - dx * stepX, y: desiredTopLeft.y + dy * stepY });
            }
            if (dx > 0 && dy > 0) {
                candidates.push({ x: desiredTopLeft.x - dx * stepX, y: desiredTopLeft.y - dy * stepY });
            }
        }
        for (const candidate of candidates) {
            if (!hasCollision(candidate.x, candidate.y)) {
                return candidate;
            }
        }
    }

    return {
        x: desiredTopLeft.x + stepX,
        y: desiredTopLeft.y + Math.round(gap * 1.5),
    };
}

/**
 * 以画布中心点为参照的自动避让定位（与 createCanvasNode 居中落位语义对齐）。
 */
export function findNonOverlappingCenter(
    desiredCenter: Position,
    size: { width: number; height: number },
    existingNodes: CanvasNodeData[],
    options?: { gap?: number; excludeIds?: Set<string> },
): Position {
    const topLeft = findNonOverlappingTopLeft(
        { x: desiredCenter.x - size.width / 2, y: desiredCenter.y - size.height / 2 },
        size,
        existingNodes,
        options,
    );
    return {
        x: topLeft.x + size.width / 2,
        y: topLeft.y + size.height / 2,
    };
}

export type CanvasAlignAxis = "left" | "centerX" | "right" | "top" | "middleY" | "bottom";
export type CanvasDistributeAxis = "horizontal" | "vertical";

function alignableIds(nodes: CanvasNodeData[], targetIds: Set<string>) {
    // 若同时选中了父编组与其子节点，仅对齐父编组以防破坏组内相对位置，或未选父编组时才独立对齐子节点
    const selectedSet = new Set(targetIds);
    return new Set(
        nodes
            .filter((node) => selectedSet.has(node.id) && !(node.metadata?.groupId && selectedSet.has(node.metadata.groupId)))
            .map((node) => node.id),
    );
}

export function alignNodes(nodes: CanvasNodeData[], targetIds: Set<string>, axis: CanvasAlignAxis): CanvasNodeData[] {
    const moveIds = alignableIds(nodes, targetIds);
    const targets = nodes.filter((node) => moveIds.has(node.id));
    if (targets.length < 2) return nodes;

    const minX = Math.min(...targets.map((n) => n.position.x));
    const maxX = Math.max(...targets.map((n) => n.position.x + n.width));
    const minY = Math.min(...targets.map((n) => n.position.y));
    const maxY = Math.max(...targets.map((n) => n.position.y + n.height));
    const midX = (minX + maxX) / 2;
    const midY = (minY + maxY) / 2;

    const deltas = new Map<string, Position>();
    for (const node of targets) {
        let nextX = node.position.x;
        let nextY = node.position.y;
        if (axis === "left") nextX = minX;
        else if (axis === "centerX") nextX = midX - node.width / 2;
        else if (axis === "right") nextX = maxX - node.width;
        else if (axis === "top") nextY = minY;
        else if (axis === "middleY") nextY = midY - node.height / 2;
        else if (axis === "bottom") nextY = maxY - node.height;
        deltas.set(node.id, { x: nextX - node.position.x, y: nextY - node.position.y });
    }

    return nodes.map((node) => {
        const directDelta = deltas.get(node.id);
        if (directDelta) {
            return {
                ...node,
                position: {
                    x: Math.round(node.position.x + directDelta.x),
                    y: Math.round(node.position.y + directDelta.y),
                },
            };
        }
        const parentGroupId = node.metadata?.groupId;
        const groupDelta = parentGroupId ? deltas.get(parentGroupId) : undefined;
        if (groupDelta) {
            return {
                ...node,
                position: {
                    x: Math.round(node.position.x + groupDelta.x),
                    y: Math.round(node.position.y + groupDelta.y),
                },
            };
        }
        return node;
    });
}

export function distributeNodes(nodes: CanvasNodeData[], targetIds: Set<string>, axis: CanvasDistributeAxis): CanvasNodeData[] {
    const moveIds = alignableIds(nodes, targetIds);
    const targets = nodes.filter((node) => moveIds.has(node.id));
    if (targets.length < 3) return nodes;

    const sorted = [...targets].sort((a, b) => (axis === "horizontal" ? a.position.x - b.position.x : a.position.y - b.position.y));
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const minStart = axis === "horizontal" ? first.position.x : first.position.y;
    const maxEnd = axis === "horizontal" ? last.position.x + last.width : last.position.y + last.height;
    const totalSize = sorted.reduce((sum, node) => sum + (axis === "horizontal" ? node.width : node.height), 0);
    const gap = (maxEnd - minStart - totalSize) / (sorted.length - 1);

    const deltas = new Map<string, Position>();
    let cursor = minStart;
    for (const node of sorted) {
        const nextX = axis === "horizontal" ? cursor : node.position.x;
        const nextY = axis === "vertical" ? cursor : node.position.y;
        deltas.set(node.id, { x: nextX - node.position.x, y: nextY - node.position.y });
        cursor += (axis === "horizontal" ? node.width : node.height) + gap;
    }

    return nodes.map((node) => {
        const directDelta = deltas.get(node.id);
        if (directDelta) {
            return {
                ...node,
                position: {
                    x: Math.round(node.position.x + directDelta.x),
                    y: Math.round(node.position.y + directDelta.y),
                },
            };
        }
        const parentGroupId = node.metadata?.groupId;
        const groupDelta = parentGroupId ? deltas.get(parentGroupId) : undefined;
        if (groupDelta) {
            return {
                ...node,
                position: {
                    x: Math.round(node.position.x + groupDelta.x),
                    y: Math.round(node.position.y + groupDelta.y),
                },
            };
        }
        return node;
    });
}
