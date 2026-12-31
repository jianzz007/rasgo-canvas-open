/**
 * 画布节点 `metadata.content` 写库前的地址归一（纯函数）。
 *
 * 单独成文件是因为 `canvas-generation-helpers.ts` 顶层拉起 localforage / i18n / store，
 * 那些在 node 下跑不动 —— 判据拆出来才能钉用例（同 `services/api/image-routing.ts` 的做法）。
 */

const RAW_PREFIX = "/api/fs/raw/";
const MEDIA_KEY_PREFIXES = ["image:", "video:", "audio:", "file:"];
/** 早期 dehydrate 只剥 `image:`，于是视频/音频被写成下面这种服务端必 404 的地址。 */
const POISONED_SERVER_URL = /^\/api\/fs\/raw\/(image|video|audio|file):/;

/** storageKey → 裸节点 id。四种媒体前缀都得剥，漏一个就拼出取不到字节的地址。 */
export function mediaNodeId(storageKey: string) {
    for (const prefix of MEDIA_KEY_PREFIXES) {
        if (storageKey.startsWith(prefix)) return storageKey.slice(prefix.length);
    }
    return storageKey;
}

/** 服务器可取回的地址（与 `GET/PUT /api/fs/raw/:id` 同一形状）。 */
export function serverFileUrl(storageKey: string) {
    return `${RAW_PREFIX}${mediaNodeId(storageKey)}`;
}

/**
 * 写库前把 content 归一成服务器地址，三条规则：
 *  - 会话级 `blob:` → 按 storageKey 换成 `/api/fs/raw/<id>`；
 *  - 已脏的历史值（`/api/fs/raw/video:<id>`）→ 就地改形式，指向的 id 不变，下次保存自愈，不必洗库；
 *  - `localOnly`（字节只在本机、上传服务器没成功）→ **绝不伪造成服务器地址**。
 *    「卡片在、图空白」的空引用就是这么写进文档的，伪装一次就等于把本机唯一副本说成服务端交付物。
 *
 * 其余形态（干净服务器地址、远程 http 直链、data URL、空值、没有 storageKey）一律原样返回，
 * 不产生无意义的 diff —— 保存是按内容指纹判冲突的，抖动会让用户看到假冲突。
 */
export function toPersistedContentUrl(content: string, storageKey?: string, localOnly?: boolean): string {
    if (!content || !storageKey) return content;
    if (content.startsWith("blob:") || POISONED_SERVER_URL.test(content)) {
        return localOnly ? content : serverFileUrl(storageKey);
    }
    return content;
}
