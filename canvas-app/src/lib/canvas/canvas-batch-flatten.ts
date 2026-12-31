import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { nodeSizeFromRatio } from "@/lib/canvas/canvas-node-size";
import { CanvasNodeType, type CanvasNodeData, type CanvasNodeMetadata, type CanvasNodeStatus, type Position } from "@/types/canvas";

/**
 * 批量生成的平铺网格（2026-09-20 起：N 张 = N 个独立图片节点 + 一个 Group 包裹，不再折叠）。
 *
 * 生成管线（project.tsx 的 image 分支）与读档迁移（flattenLegacyBatchNodes）共用这一份布局，
 * 两处算出来的网格必须一致 —— 别在任何一边单独调格子。
 */
export const BATCH_GRID_GAP = 18;
export const BATCH_MAX_COLUMNS = 4;
/** Group 节点框住网格时的内边距，与手动编组（groupSelectedNodes）一致。 */
export const BATCH_GROUP_PADDING = 32;

export type BatchGridLayout = {
    /** 第 i 张的左上角世界坐标。 */
    positions: Position[];
    /** 网格内容区（不含组内边距）的包围盒。 */
    bounds: { x: number; y: number; width: number; height: number };
};

export function batchGridLayout(count: number, origin: Position, cell: { width: number; height: number }): BatchGridLayout {
    const total = Math.max(1, Math.floor(count));
    const columns = Math.min(total, BATCH_MAX_COLUMNS);
    const rows = Math.ceil(total / columns);
    const positions = Array.from({ length: total }, (_, index) => ({
        x: origin.x + (index % columns) * (cell.width + BATCH_GRID_GAP),
        y: origin.y + Math.floor(index / columns) * (cell.height + BATCH_GRID_GAP),
    }));
    return {
        positions,
        bounds: {
            x: origin.x,
            y: origin.y,
            width: columns * cell.width + (columns - 1) * BATCH_GRID_GAP,
            height: rows * cell.height + (rows - 1) * BATCH_GRID_GAP,
        },
    };
}

/**
 * 平铺格子的基准尺寸：由生成尺寸（`metadata.size`，如 "1:1"/"16:9"/"3:4"）推比例，
 * 与 `applyNodeConfigPatch`（在节点上改尺寸面板）同一套换算 —— 宽图扁框、竖图窄框，
 * 不会出现图和框比例对不上的留白。"auto" 或解析不出比例时回落图片节点默认尺寸。
 */
export function batchCellSize(size?: string) {
    const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
    const matched = size && size !== "auto" ? nodeSizeFromRatio(size, spec.width, spec.height) : null;
    if (!matched) return { width: spec.width, height: spec.height };
    // 尺寸取整：画布节点宽高是非整数时拖拽/吸附会出现亚像素抖动。
    return { width: Math.round(matched.width), height: Math.round(matched.height) };
}

/**
 * 旧「批次」字段的结构快照。`CanvasNodeMetadata.images` / `primaryImageId` 已随折叠式批量渲染
 * 一起删除（2026-09-20，改为真节点编组平铺），只有读档迁移还需要认得它们 —— 所以这里用
 * 独立结构类型从 metadata 里读，而不是把旧字段留在正式类型上。
 */
type LegacyBatchImage = {
    id: string;
    status: CanvasNodeStatus;
    errorDetails?: string;
    content: string;
    storageKey: string;
    naturalWidth: number;
    naturalHeight: number;
    bytes: number;
    mimeType: string;
};

type LegacyBatchMetadata = {
    images?: LegacyBatchImage[];
    primaryImageId?: string;
};

const BATCH_CHILD_METADATA_KEYS = ["prompt", "generationType", "model", "size", "quality", "background", "count", "references", "createdAt"] as const;

/**
 * 从 metadata 里挑出要复制给子节点的生成参数字段（只挑白名单里的，别把 status/errorDetails
 * 之类的运行态字段带给子节点）。
 */
function carriedMetadataFrom(metadata: CanvasNodeMetadata): CanvasNodeMetadata {
    const carried: CanvasNodeMetadata = {};
    for (const key of BATCH_CHILD_METADATA_KEYS) {
        const value = metadata[key];
        if (value !== undefined) carried[key] = value as never;
    }
    return carried;
}

/**
 * 把旧「单节点装 images[]」的批量节点摊平成真节点（读档时跑一次，随后文档里不再有 images[]）。
 *
 * 规则：
 * - `images` 恰有 1 张：只剥掉批次字段，节点就是普通单图节点（尺寸不动）。
 * - 多张：主图留在原节点（**原 id 不动**，入边/标题/连线全保留），其余每张建成
 *   `${节点id}:${图片id}` 的新 Image 节点，网格平铺，外套 Group（id `${节点id}:group`）。
 * - error 槽位照建（可重试节点）；loading/idle 且无内容的槽位丢弃（读档链的
 *   resetInterruptedGeneration 已把中断的 loading 标成 error，这里正常收不到 loading）。
 * - 格子统一尺寸居中留白，主节点也一并归一格尺寸。
 *
 * **确定性 id 是跨设备安全的关键**：两台设备同时打开同一份未迁移的文档会各自迁移一份，
 * 只要两边算出相同的子节点 id，服务端按 id 合并就天然去重；函数幂等（文档里已无 images[]
 * 则原样返回），用户删掉的子节点不会在下次读档时复活。
 */
export function flattenLegacyBatchNodes(nodes: CanvasNodeData[]): CanvasNodeData[] {
    let changed = false;
    const extra: CanvasNodeData[] = [];
    const next = nodes.map((node) => {
        const metadata = (node.metadata || {}) as CanvasNodeMetadata & LegacyBatchMetadata;
        const images = metadata.images;
        if (node.type !== CanvasNodeType.Image || !images?.length) return node;
        changed = true;

        const primaryImageId = metadata.primaryImageId || images[0].id;
        const primary = images.find((image) => image.id === primaryImageId) || images[0];
        // 格子尺寸跟生成比例走（旧 metadata.size 是生成时的快照）。
        const cell = batchCellSize(metadata.size);
        const isBatch = images.length > 1;

        const carriedMetadata = carriedMetadataFrom(metadata);

        const childMetadata = (image: LegacyBatchImage): CanvasNodeMetadata => ({
            ...carriedMetadata,
            status: image.status === "success" ? "success" : "error",
            errorDetails: image.status === "error" ? image.errorDetails || metadata.errorDetails : undefined,
            content: image.content,
            storageKey: image.storageKey,
            naturalWidth: image.naturalWidth,
            naturalHeight: image.naturalHeight,
            bytes: image.bytes,
            mimeType: image.mimeType,
        });

        if (!isBatch) {
            return {
                ...node,
                metadata: {
                    ...metadata,
                    ...childMetadata(primary),
                    // 单张图节点保持原有尺寸（它是按图适配过的），只剥批次字段。
                    images: undefined,
                    primaryImageId: undefined,
                },
            };
        }

        const grid = batchGridLayout(images.length, node.position, cell);
        const groupId = `${node.id}:group`;
        images.forEach((image, index) => {
            if (index === 0) return; // 主图留在原节点，跳过。
            // loading/idle 且无内容：没有可显示、可重试的东西，直接丢。
            if (image.status !== "error" && !image.content) return;
            extra.push({
                id: `${node.id}:${image.id}`,
                type: CanvasNodeType.Image,
                title: node.title,
                position: grid.positions[index],
                width: cell.width,
                height: cell.height,
                metadata: { ...childMetadata(image), groupId },
            });
        });

        return {
            ...node,
            width: cell.width,
            height: cell.height,
            metadata: {
                ...metadata,
                ...childMetadata(primary),
                images: undefined,
                primaryImageId: undefined,
            },
        };
    });
    if (!changed) return nodes;

    // 给这批新节点补 Group 包裹（每个批次一个）。
    const groupIds = new Set(extra.map((child) => child.metadata?.groupId).filter((id): id is string => Boolean(id)));
    if (groupIds.size) {
        for (const groupId of groupIds) {
            const sourceId = groupId.replace(/:group$/, "");
            const source = next.find((node) => node.id === sourceId);
            if (!source) continue;
            const imageCount = (source.metadata as LegacyBatchMetadata | undefined)?.images?.length;
            // 主节点已剥掉 images[] 时（理论上不会走到，防御兜底）按 2 张算。
            const cell = batchCellSize(source.metadata?.size);
            const grid = batchGridLayout(Math.max(2, imageCount || 2), source.position, cell);
            extra.push({
                id: groupId,
                type: CanvasNodeType.Group,
                title: source.title,
                position: { x: grid.bounds.x - BATCH_GROUP_PADDING, y: grid.bounds.y - BATCH_GROUP_PADDING },
                width: grid.bounds.width + BATCH_GROUP_PADDING * 2,
                height: grid.bounds.height + BATCH_GROUP_PADDING * 2,
                metadata: {},
            });
        }
    }
    return [...next, ...extra];
}
