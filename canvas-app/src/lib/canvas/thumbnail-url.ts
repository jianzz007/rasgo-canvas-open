/**
 * 画布图片节点的「显示用 URL」→ 缩略图 URL。
 *
 * 背景（外网/隧道场景）：节点只显示 ~340px 宽，但此前 `metadata.content` 直接指向
 * `/api/fs/raw/<id>` 的**原图** —— 库里平均 1.9MB、最大 25MB，一个 20 张图的画布
 * 打开就要传近 40MB。服务端 `GET /api/fs/thumbnail/:id` 会用 sharp 生成 640px webp
 * （实测压到原图的 0.1%~1.5%）并落盘缓存，这里负责把显示地址换成它。
 *
 * 约定：
 * - **只用于铺在画布/列表里的 `<img src>`**。点开大图预览（antd PreviewGroup）、
 *   下载、导出、当作生成参考图 —— 这些都要**原图**，继续用 `metadata.content`。
 * - 非 `/api/fs/raw/` 形态的地址（blob:、data:、外链）原样返回：它们本来就不是服务端资产。
 * - 服务端在无法生成缩略图（非图片 / sharp 缺失 / 极小图）时会**回退返回原图字节**，
 *   所以这里不需要额外判断，最差情况就是退化成原来的行为。
 */
const RAW_PREFIX = "/api/fs/raw/";
const THUMB_PREFIX = "/api/fs/thumbnail/";
const PREVIEW_PREFIX = "/api/fs/preview/";
const IMAGE_KEY_PREFIX = "image:";
const VIDEO_KEY_PREFIX = "video:";

/**
 * 推导灯箱大图预览用的 1600px WebP 轻量地址（/api/fs/preview/<id>）。
 * 仅用于「点开查看预览」，绝不改动原图；下载 / 编辑 / 导出 / 参考图仍使用原始 URL（/api/fs/raw/<id>）。
 */
export function previewImageUrl(content?: string, storageKey?: string, localOnly?: boolean) {
    if (!content) return "";
    if (content.startsWith(RAW_PREFIX)) {
        const [pureId] = content.slice(RAW_PREFIX.length).split(/[?#]/);
        return pureId ? `${PREVIEW_PREFIX}${pureId}` : content;
    }
    if (!localOnly && storageKey?.startsWith(IMAGE_KEY_PREFIX) && content.startsWith("blob:")) {
        const id = storageKey.slice(IMAGE_KEY_PREFIX.length).trim();
        if (id) return `${PREVIEW_PREFIX}${id}`;
    }
    return content;
}

/**
 * 推导节点/卡片显示用的缩略图地址。
 * - 兼容直接传入 `/api/fs/raw/<id>`；
 * - 若同时传入服务端已落库的 `storageKey`（`image:<id>`）且非 `localOnly`，即使 `content` 已被
 *   IndexedDB 水合为会话级 `blob:` 原图（3~25MB），显示层依然走 640px webp 缩略图，避免几十张 4K
 *   原图在画布节点上直接解码占满 GPU 显存；点开灯箱/下载/生成参考图仍直接用本地 `blob:` 秒开。
 */
export function thumbnailUrl(content?: string, storageKey?: string, localOnly?: boolean) {
    if (!content) return "";
    if (content.startsWith(RAW_PREFIX)) {
        const id = content.slice(RAW_PREFIX.length);
        // 带 query（如 ?name=xxx）时只取 id 部分再拼，避免把查询串带到缩略图端点。
        const [pureId] = id.split(/[?#]/);
        return pureId ? `${THUMB_PREFIX}${pureId}` : content;
    }
    if (!localOnly && storageKey?.startsWith(IMAGE_KEY_PREFIX) && content.startsWith("blob:")) {
        const id = storageKey.slice(IMAGE_KEY_PREFIX.length).trim();
        if (id) return `${THUMB_PREFIX}${id}`;
    }
    return content;
}

/**
 * 推导服务端视频节点的首帧封面地址（/api/fs/thumbnail/<id>）。
 * 仅对服务端已落库视频返回封面 URL；本地纯 blob:/外链返回空串，由前端直接走原生 <video>。
 */
export function videoPosterUrl(content?: string, storageKey?: string, localOnly?: boolean): string {
    if (!content) return "";
    if (content.startsWith(RAW_PREFIX)) {
        const [pureId] = content.slice(RAW_PREFIX.length).split(/[?#]/);
        return pureId ? `${THUMB_PREFIX}${pureId}` : "";
    }
    if (!localOnly && storageKey?.startsWith(VIDEO_KEY_PREFIX) && content.startsWith("blob:")) {
        const id = storageKey.slice(VIDEO_KEY_PREFIX.length).trim();
        return id ? `${THUMB_PREFIX}${id}` : "";
    }
    return "";
}
