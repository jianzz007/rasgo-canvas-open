import type { CanvasConnection, CanvasNodeData, ViewportTransform } from "@/types/canvas";

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 5;

/** DOM 模式允许同时挂载的普通节点上限，超过后自动切换至 Canvas2D LOD 层以保持 60fps。 */
export const LOD_ENTER_NODE_COUNT = 96;
/** 退出 LOD 回到完整 DOM 模式的节点滞回阈值（低于进入阈值避免边界抖动）。 */
export const LOD_EXIT_NODE_COUNT = 80;
/** 交互期间（缩放/平移进行中）更早切入 LOD 的节点阈值，消除大规模 DOM 挂载风暴。 */
export const LOD_INTERACTING_NODE_COUNT = 64;

/** 缩放比例低于该值时直接切入 LOD（此时单卡屏幕尺寸已极小，DOM 细粒度控件不可交互）。 */
export const LOD_ENTER_SCALE = 0.24;
/** 退出 LOD 的缩放滞回阈值。 */
export const LOD_EXIT_SCALE = 0.27;
/** 交互期间提前切入 LOD 的缩放阈值（仅在画布节点总数超过阈值时触发）。 */
export const LOD_INTERACTING_SCALE = 0.30;
/** 低于此总节点数的小画布仅在极低缩放比下切入 LOD，日常中近景保持纯 DOM 缩放。 */
export const SMALL_CANVAS_NODE_THRESHOLD = 96;

/** SVG 连线层上限：超过此可见连线数时由 Canvas2D 层直接绘制，避免上千条 SVG path 拖慢合成。 */
export const CANVAS_CONNECTIONS_THRESHOLD = 64;

export type ZoomAnchor = {
    screenX: number;
    screenY: number;
    worldX: number;
    worldY: number;
};

export type ViewportAnimationTarget = {
    viewport: ViewportTransform;
    anchor: ZoomAnchor | null;
    /** 阻尼系数（1/s）：越大响应越干脆，越小过渡越柔和。 */
    damping: number;
};

export type WorldBounds = {
    viewLeft: number;
    viewTop: number;
    viewRight: number;
    viewBottom: number;
    width: number;
    height: number;
};

export function clampZoom(k: number): number {
    if (!Number.isFinite(k)) return 1;
    return Math.min(Math.max(k, MIN_ZOOM), MAX_ZOOM);
}

/**
 * 统一归一化各平台/浏览器的滚轮 deltaY（像素 / 行 / 页模式），并限幅防瞬时尖峰。
 */
export function normalizeWheelDelta(deltaY: number, deltaMode: number): number {
    let px = deltaY;
    if (deltaMode === 1) px = deltaY * 32;
    else if (deltaMode === 2) px = deltaY * 320;
    if (!Number.isFinite(px)) return 0;
    return Math.max(-260, Math.min(260, px));
}

/**
 * 判断该滚轮事件更接近触控板双指缩放/精细滚动还是传统鼠标棘轮刻档。
 * 触控板 pinch（浏览器合成 ctrlKey=true）或极小连续像素增量使用更紧致的阻尼，跟手不发粘；
 * 鼠标棘轮（典型 deltaY ≈ ±100/±120）使用顺滑对数阻尼，彻底消除离散跳变感。
 */
export function isFineWheelInput(deltaY: number, deltaMode: number, ctrlKey: boolean): boolean {
    if (ctrlKey) return true;
    if (deltaMode !== 0) return false;
    const abs = Math.abs(deltaY);
    return abs > 0 && abs < 36;
}

/**
 * 基于当前目标矩阵与指针屏幕位置计算新的平滑缩放目标（保持指针下方世界坐标严格锚定）。
 */
export function computeWheelZoomTarget(params: {
    current: ViewportTransform;
    activeTarget: ViewportAnimationTarget | null;
    deltaY: number;
    deltaMode: number;
    ctrlKey: boolean;
    mouseX: number;
    mouseY: number;
}): ViewportAnimationTarget | null {
    const { current, activeTarget, deltaY, deltaMode, ctrlKey, mouseX, mouseY } = params;
    const normalized = normalizeWheelDelta(deltaY, deltaMode);
    if (normalized === 0) return null;

    const fine = isFineWheelInput(deltaY, deltaMode, ctrlKey);
    // 触控板 pinch（ctrlKey）每单位像素幅度更敏感；普通鼠标滚轮一格（~100px）约缩放 16%，手感接近 Figma/Lovart。
    const sensitivity = ctrlKey ? 0.0068 : 0.00155;
    const factor = Math.exp(-normalized * sensitivity);

    // 若上一次缩放仍在缓动中且指针位置几乎未动，继续在原目标 k 上累乘，保证快滚时缩放量不丢、不打架；
    // 若指针明显移到了新位置，以当前画面坐标重新锁定锚点，确保新焦点立刻精准跟手。
    const reuseAnchor =
        activeTarget?.anchor &&
        Math.hypot(activeTarget.anchor.screenX - mouseX, activeTarget.anchor.screenY - mouseY) < 24;

    const baseK = activeTarget ? activeTarget.viewport.k : current.k;
    const nextK = clampZoom(baseK * factor);

    const worldX = reuseAnchor
        ? activeTarget.anchor!.worldX
        : (mouseX - current.x) / current.k;
    const worldY = reuseAnchor
        ? activeTarget.anchor!.worldY
        : (mouseY - current.y) / current.k;

    const anchor: ZoomAnchor = { screenX: mouseX, screenY: mouseY, worldX, worldY };
    return {
        viewport: {
            x: mouseX - worldX * nextK,
            y: mouseY - worldY * nextK,
            k: nextK,
        },
        anchor,
        // 触控板双指 pinch 几乎 1:1 跟手（damping=36）；普通鼠标滚轮 ~140ms 顺滑缓停（damping=20）。
        damping: fine ? 36 : 20,
    };
}

/**
 * 帧率无关的对数尺度阻尼推进：
 * - 缩放系数 k 在对数空间插值，保证 5% → 500% 全区间视觉缩放速率完全均匀；
 * - 有锚点时每帧直接由 (anchor.screen - anchor.world * nextK) 反推平移，零像素漂移；
 * - 无锚点（如聚焦节点 / 重置视图）在世界中心空间插值，消除线性插值 x/y/k 产生的弧线偏移。
 */
export function stepViewportAnimation(
    current: ViewportTransform,
    targetState: ViewportAnimationTarget,
    dtMs: number,
    viewportSize: { width: number; height: number },
): { viewport: ViewportTransform; settled: boolean } {
    const dt = Math.min(Math.max(dtMs, 1), 64) / 1000;
    const alpha = 1 - Math.exp(-dt * targetState.damping);

    const curK = clampZoom(current.k);
    const dstK = clampZoom(targetState.viewport.k);
    const logCur = Math.log(curK);
    const logDst = Math.log(dstK);
    const nextLogK = logCur + (logDst - logCur) * alpha;
    const nextK = clampZoom(Math.exp(nextLogK));

    let nextX: number;
    let nextY: number;

    if (targetState.anchor) {
        const { screenX, screenY, worldX, worldY } = targetState.anchor;
        nextX = screenX - worldX * nextK;
        nextY = screenY - worldY * nextK;
    } else {
        const cx = viewportSize.width * 0.5;
        const cy = viewportSize.height * 0.5;
        const curWorldCx = (cx - current.x) / curK;
        const curWorldCy = (cy - current.y) / curK;
        const dstWorldCx = (cx - targetState.viewport.x) / dstK;
        const dstWorldCy = (cy - targetState.viewport.y) / dstK;
        const nextWorldCx = curWorldCx + (dstWorldCx - curWorldCx) * alpha;
        const nextWorldCy = curWorldCy + (dstWorldCy - curWorldCy) * alpha;
        nextX = cx - nextWorldCx * nextK;
        nextY = cy - nextWorldCy * nextK;
    }

    const kDiff = Math.abs(Math.log(dstK / nextK));
    const xDiff = Math.abs(targetState.viewport.x - nextX);
    const yDiff = Math.abs(targetState.viewport.y - nextY);
    if (kDiff < 0.0005 && xDiff < 0.25 && yDiff < 0.25) {
        return { viewport: { ...targetState.viewport }, settled: true };
    }

    return {
        viewport: { x: nextX, y: nextY, k: nextK },
        settled: false,
    };
}

/**
 * 计算视口在世界坐标系下的可见矩形（含屏幕比例自适应 overscan，避免轻微平移频繁触发节点增删）。
 */
export function computeWorldBounds(
    viewport: ViewportTransform,
    viewportSize: { width: number; height: number },
    paddingScreenPx = 280,
): WorldBounds {
    const width = viewportSize.width || 1280;
    const height = viewportSize.height || 800;
    const k = clampZoom(viewport.k);
    const padWorld = Math.max(240, paddingScreenPx / k);
    const viewLeft = -viewport.x / k - padWorld;
    const viewTop = -viewport.y / k - padWorld;
    const viewRight = viewLeft + width / k + padWorld * 2;
    const viewBottom = viewTop + height / k + padWorld * 2;
    return { viewLeft, viewTop, viewRight, viewBottom, width, height };
}

/**
 * 判断实时视口是否仍在已提交的 DOM overscan 安全区内（用于平移/缩放期间跳过不必要的 React 重算）。
 */
export function isViewportInsideBounds(
    viewport: ViewportTransform,
    viewportSize: { width: number; height: number },
    committedBounds: WorldBounds,
): boolean {
    const k = clampZoom(viewport.k);
    const width = viewportSize.width || 1280;
    const height = viewportSize.height || 800;
    const left = -viewport.x / k;
    const top = -viewport.y / k;
    const right = left + width / k;
    const bottom = top + height / k;
    return (
        left >= committedBounds.viewLeft &&
        top >= committedBounds.viewTop &&
        right <= committedBounds.viewRight &&
        bottom <= committedBounds.viewBottom
    );
}

/**
 * 带滞回的渲染模式判定：在 1500+ 节点缩小时及时切入 Canvas2D LOD，在小画布/近景下保持纯 DOM 零割裂。
 */
export function evaluateLodMode(params: {
    wasLod: boolean;
    scale: number;
    visibleNodeCount: number;
    totalNodeCount: number;
    isInteracting: boolean;
}): boolean {
    const { wasLod, scale, visibleNodeCount, totalNodeCount, isInteracting } = params;
    if (totalNodeCount === 0) return false;

    const isSmallCanvas = totalNodeCount <= SMALL_CANVAS_NODE_THRESHOLD;

    if (wasLod) {
        // 已在 LOD 模式：缩放/平移尚未结束时不急于切回 DOM，避免半途挂载大量节点掉帧。
        if (isInteracting) return true;
        if (scale < LOD_EXIT_SCALE) return true;
        if (visibleNodeCount > LOD_EXIT_NODE_COUNT) return true;
        return false;
    }

    // 当前在 DOM 模式：
    if (scale < LOD_ENTER_SCALE) return true;
    if (visibleNodeCount > LOD_ENTER_NODE_COUNT) return true;
    if (isInteracting && !isSmallCanvas) {
        if (scale < LOD_INTERACTING_SCALE || visibleNodeCount > LOD_INTERACTING_NODE_COUNT) {
            return true;
        }
    }
    return false;
}

const SPATIAL_CELL_SIZE = 640;

/**
 * 轻量空间哈希索引：将 1500+ 节点按世界坐标网格分桶，视口裁剪与命中检测均为 O(可见桶)。
 * 内部保留节点原始数组下标以稳定维持 Z-order（渲染与点选顺序与原数组完全一致）。
 */
export class NodeSpatialIndex {
    private readonly cells = new Map<string, number[]>();
    private readonly nodes: CanvasNodeData[];
    private readonly cellSize: number;
    private stamp = 0;
    private readonly seen: Int32Array;

    constructor(nodes: CanvasNodeData[], cellSize = SPATIAL_CELL_SIZE) {
        this.nodes = nodes;
        this.cellSize = cellSize;
        this.seen = new Int32Array(nodes.length);

        for (let i = 0; i < nodes.length; i++) {
            const node = nodes[i];
            const minCx = Math.floor(node.position.x / cellSize);
            const maxCx = Math.floor((node.position.x + node.width) / cellSize);
            const minCy = Math.floor(node.position.y / cellSize);
            const maxCy = Math.floor((node.position.y + node.height) / cellSize);
            // 保护超大异常节点避免填爆哈希桶
            if ((maxCx - minCx + 1) * (maxCy - minCy + 1) > 128) {
                const key = "overflow";
                let bucket = this.cells.get(key);
                if (!bucket) {
                    bucket = [];
                    this.cells.set(key, bucket);
                }
                bucket.push(i);
                continue;
            }
            for (let cx = minCx; cx <= maxCx; cx++) {
                for (let cy = minCy; cy <= maxCy; cy++) {
                    const key = `${cx},${cy}`;
                    let bucket = this.cells.get(key);
                    if (!bucket) {
                        bucket = [];
                        this.cells.set(key, bucket);
                    }
                    bucket.push(i);
                }
            }
        }
    }

    /** 仅统计与矩形相交的节点数量（零数组分配，适合 60fps 帧内快速决策）。 */
    countInRect(left: number, top: number, right: number, bottom: number, cap = Infinity): number {
        const total = this.nodes.length;
        if (total === 0) return 0;

        const minCx = Math.floor(left / this.cellSize);
        const maxCx = Math.floor(right / this.cellSize);
        const minCy = Math.floor(top / this.cellSize);
        const maxCy = Math.floor(bottom / this.cellSize);
        const cellCount = (maxCx - minCx + 1) * (maxCy - minCy + 1);

        // 视口跨桶极多（例如 5% 极远俯瞰）时直接线性扫节点数组反而更快（1500 次 AABB < 0.04ms）
        if (cellCount > total) {
            let count = 0;
            for (let i = 0; i < total; i++) {
                const n = this.nodes[i];
                if (n.position.x + n.width > left && n.position.x < right && n.position.y + n.height > top && n.position.y < bottom) {
                    count++;
                    if (count >= cap) return count;
                }
            }
            return count;
        }

        const mark = this.nextStamp();
        let count = 0;

        const visitBucket = (bucket: number[] | undefined) => {
            if (!bucket) return false;
            for (let j = 0; j < bucket.length; j++) {
                const idx = bucket[j];
                if (this.seen[idx] === mark) continue;
                this.seen[idx] = mark;
                const n = this.nodes[idx];
                if (n.position.x + n.width > left && n.position.x < right && n.position.y + n.height > top && n.position.y < bottom) {
                    count++;
                    if (count >= cap) return true;
                }
            }
            return false;
        };

        if (visitBucket(this.cells.get("overflow"))) return count;

        for (let cx = minCx; cx <= maxCx; cx++) {
            for (let cy = minCy; cy <= maxCy; cy++) {
                if (visitBucket(this.cells.get(`${cx},${cy}`))) return count;
            }
        }
        return count;
    }

    /** 查询与世界矩形相交的节点，保持原始数组顺序。 */
    queryRect(left: number, top: number, right: number, bottom: number): CanvasNodeData[] {
        const total = this.nodes.length;
        if (total === 0) return [];

        const minCx = Math.floor(left / this.cellSize);
        const maxCx = Math.floor(right / this.cellSize);
        const minCy = Math.floor(top / this.cellSize);
        const maxCy = Math.floor(bottom / this.cellSize);
        const cellCount = (maxCx - minCx + 1) * (maxCy - minCy + 1);

        if (cellCount > total) {
            const result: CanvasNodeData[] = [];
            for (let i = 0; i < total; i++) {
                const n = this.nodes[i];
                if (n.position.x + n.width > left && n.position.x < right && n.position.y + n.height > top && n.position.y < bottom) {
                    result.push(n);
                }
            }
            return result;
        }

        const mark = this.nextStamp();
        const indices: number[] = [];

        const visitBucket = (bucket: number[] | undefined) => {
            if (!bucket) return;
            for (let j = 0; j < bucket.length; j++) {
                const idx = bucket[j];
                if (this.seen[idx] === mark) continue;
                this.seen[idx] = mark;
                const n = this.nodes[idx];
                if (n.position.x + n.width > left && n.position.x < right && n.position.y + n.height > top && n.position.y < bottom) {
                    indices.push(idx);
                }
            }
        };

        visitBucket(this.cells.get("overflow"));
        for (let cx = minCx; cx <= maxCx; cx++) {
            for (let cy = minCy; cy <= maxCy; cy++) {
                visitBucket(this.cells.get(`${cx},${cy}`));
            }
        }

        indices.sort((a, b) => a - b);
        const result = new Array<CanvasNodeData>(indices.length);
        for (let i = 0; i < indices.length; i++) {
            result[i] = this.nodes[indices[i]];
        }
        return result;
    }

    /**
     * 世界坐标点命中检测（供 LOD 模式下点击/双击/右键/拖拽节点使用）。
     * 尊重视觉层级：选中节点优先于普通节点，普通节点优先于 Group 背景容器，同层级取数组靠后者。
     */
    hitTestPoint(worldX: number, worldY: number, selectedIds?: ReadonlySet<string>): CanvasNodeData | null {
        const cx = Math.floor(worldX / this.cellSize);
        const cy = Math.floor(worldY / this.cellSize);
        const bucket = this.cells.get(`${cx},${cy}`);
        const overflow = this.cells.get("overflow");
        if (!bucket && !overflow) return null;

        let bestNode: CanvasNodeData | null = null;
        let bestRank = -1;
        let bestIdx = -1;

        const check = (list: number[] | undefined) => {
            if (!list) return;
            for (let i = 0; i < list.length; i++) {
                const idx = list[i];
                const node = this.nodes[idx];
                if (
                    worldX < node.position.x ||
                    worldX > node.position.x + node.width ||
                    worldY < node.position.y ||
                    worldY > node.position.y + node.height
                ) {
                    continue;
                }
                const rank = node.type === "group" ? 0 : selectedIds?.has(node.id) ? 2 : 1;
                if (rank > bestRank || (rank === bestRank && idx > bestIdx)) {
                    bestNode = node;
                    bestRank = rank;
                    bestIdx = idx;
                }
            }
        };

        check(bucket);
        check(overflow);
        return bestNode;
    }

    private nextStamp(): number {
        this.stamp++;
        if (this.stamp >= 0x7fffffff) {
            this.seen.fill(0);
            this.stamp = 1;
        }
        return this.stamp;
    }
}

/**
 * 贝塞尔连线命中检测（供 Canvas2D 连线层支持点击选中与右键菜单）。
 * 在粗包围盒剪枝后沿三次贝塞尔采样 12 段求点到线段最近距离。
 */
export function hitTestConnectionAt(
    worldX: number,
    worldY: number,
    connections: CanvasConnection[],
    nodeById: ReadonlyMap<string, CanvasNodeData>,
    hitRadiusWorld: number,
): CanvasConnection | null {
    const r2 = hitRadiusWorld * hitRadiusWorld;
    const margin = Math.max(hitRadiusWorld, 60);

    for (let i = connections.length - 1; i >= 0; i--) {
        const conn = connections[i];
        const from = nodeById.get(conn.fromNodeId);
        const to = nodeById.get(conn.toNodeId);
        if (!from || !to) continue;

        const x0 = from.position.x + from.width;
        const y0 = from.position.y + from.height * 0.5;
        const x3 = to.position.x;
        const y3 = to.position.y + to.height * 0.5;
        const dx = Math.abs(x3 - x0);
        const curvature = Math.max(dx * 0.5, 50);
        const x1 = x0 + curvature;
        const x2 = x3 - curvature;

        const minX = Math.min(x0, x1, x2, x3) - margin;
        const maxX = Math.max(x0, x1, x2, x3) + margin;
        const minY = Math.min(y0, y3) - margin;
        const maxY = Math.max(y0, y3) + margin;
        if (worldX < minX || worldX > maxX || worldY < minY || worldY > maxY) continue;

        const steps = 12;
        let prevX = x0;
        let prevY = y0;
        for (let s = 1; s <= steps; s++) {
            const t = s / steps;
            const mt = 1 - t;
            const mt2 = mt * mt;
            const t2 = t * t;
            const px = mt2 * mt * x0 + 3 * mt2 * t * x1 + 3 * mt * t2 * x2 + t2 * t * x3;
            const py = mt2 * mt * y0 + 3 * mt2 * t * y0 + 3 * mt * t2 * y3 + t2 * t * y3;
            if (distToSegmentSq(worldX, worldY, prevX, prevY, px, py) <= r2) {
                return conn;
            }
            prevX = px;
            prevY = py;
        }
    }
    return null;
}

function distToSegmentSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
    const abx = bx - ax;
    const aby = by - ay;
    const lenSq = abx * abx + aby * aby;
    if (lenSq <= 1e-6) {
        const dx = px - ax;
        const dy = py - ay;
        return dx * dx + dy * dy;
    }
    const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lenSq));
    const cx = ax + t * abx;
    const cy = ay + t * aby;
    const dx = px - cx;
    const dy = py - cy;
    return dx * dx + dy * dy;
}

/**
 * 计算自适应背景网格间距与透明度：随缩放按 2 的幂次跳档（48 → 96 → 192 → 384...），
 * 防止缩放到 5% 时出现 2.4px 密纹摩尔效应与全屏 CPU 重绘。
 */
export function computeAdaptiveGridMetrics(scale: number, baseSpacing = 48): {
    stepPx: number;
    alpha: number;
    dotRadius: number;
} {
    const k = clampZoom(scale);
    let worldStep = baseSpacing;
    while (worldStep * k < 18 && worldStep < baseSpacing * 64) {
        worldStep *= 2;
    }
    const stepPx = worldStep * k;
    // 18px → 36px 区间平滑淡入，消除跳档瞬间的突变感
    const fade = Math.max(0.28, Math.min(1, (stepPx - 12) / 24));
    const dotRadius = k < 0.2 ? 0.9 : k < 0.5 ? 1.05 : 1.15;
    return { stepPx, alpha: fade * 0.42, dotRadius };
}

export type ViewportFrameListener = (viewport: ViewportTransform, interacting: boolean) => void;

/**
 * 轻量命令式视口广播通道：
 * 缩放/平移的每一帧通过此总线直接驱动 DOM transform、背景网格、LOD 画布、缩略图红框、
 * 缩放百分比文本与悬浮工具条，完全绕过 5000 行 React 根组件重渲染。
 */
export class ViewportChannel {
    private current: ViewportTransform;
    private interacting = false;
    private readonly listeners = new Set<ViewportFrameListener>();

    constructor(initial: ViewportTransform = { x: 0, y: 0, k: 1 }) {
        this.current = { ...initial };
    }

    get(): ViewportTransform {
        return this.current;
    }

    isInteracting(): boolean {
        return this.interacting;
    }

    emit(viewport: ViewportTransform, interacting: boolean): void {
        this.current = viewport;
        this.interacting = interacting;
        this.listeners.forEach((listener) => listener(viewport, interacting));
    }

    subscribe(listener: ViewportFrameListener): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }
}
