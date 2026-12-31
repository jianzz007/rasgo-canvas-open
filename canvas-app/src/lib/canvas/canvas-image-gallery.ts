import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

export type CanvasGalleryImage = {
    /** 所属节点 id。 */
    nodeId: string;
    /** 批次内的图片 id；单图节点为空串。 */
    imageId: string;
    content: string;
    storageKey?: string;
    alt: string;
};

/**
 * 同一行的判据高度：节点纵向中心落在同一个 `GALLERY_ROW_HEIGHT` 区间就算一行。
 * 取 260（略大于默认图片节点高 240），让轻微错位的节点留在同一行而不会被拆开。
 */
const GALLERY_ROW_HEIGHT = 260;

/**
 * 汇总画布上所有可放大查看的图片，按「从上到下、从左到右」的阅读顺序排列 —— 这个顺序就是
 * 预览层里左右方向键的切换顺序。
 *
 * 只收录有内容的图：loading / error 的占位节点没有 content，不进画廊。
 * （批量生成的多张图自 2026-09-20 起是多个独立节点，天然各自进画廊，顺序由网格坐标决定。）
 */
export function buildCanvasImageGallery(nodes: CanvasNodeData[]): CanvasGalleryImage[] {
    return nodes
        .filter((node) => node.type === CanvasNodeType.Image)
        .map((node) => ({ node, row: Math.floor((node.position.y + node.height / 2) / GALLERY_ROW_HEIGHT) }))
        .sort((a, b) => (a.row === b.row ? a.node.position.x - b.node.position.x : a.row - b.row))
        .map(({ node }) => nodeGalleryImages(node))
        .flat();
}

/**
 * 在画廊里定位预览起点。`imageId` 为空表示「打开该节点的主图」—— 节点双击、工具栏「查看大图」、
 * 侧栏预览按钮都走这条路径，此时取该节点第一条（单图节点只有一条）。
 * 返回 -1 表示该图已不在画廊里（例如预览期间被删除），调用方据此关闭预览层。
 */
export function findGalleryIndex(images: CanvasGalleryImage[], nodeId: string | null, imageId: string | null) {
    if (!nodeId) return -1;
    if (imageId) return images.findIndex((image) => image.nodeId === nodeId && image.imageId === imageId);
    return images.findIndex((image) => image.nodeId === nodeId);
}

function nodeGalleryImages(node: CanvasNodeData): CanvasGalleryImage[] {
    const content = node.metadata?.content;
    return content ? [{ nodeId: node.id, imageId: node.id, content, storageKey: node.metadata?.storageKey, alt: node.title || "" }] : [];
}
