/**
 * 保存冲突的判据：本地这份与服务端那份**内容上是否真的不同**。
 *
 * 单独成模块（无浏览器依赖）只为能在 node 下跑用例。
 *
 * 存在的理由有两条，都是实测踩出来的：
 * 1. 视口、标题、坐标这些差异不该被当成"两份不同的劳动"。两个标签页各拖一下画布就能把对方的
 *    版本号顶旧，若此时无条件另存副本，一次事故里刷出过 10 份与原件逐字节相同的垃圾（2026-10-02）。
 * 2. **空占位卡也不算劳动**。生成链路先落一张 `content` 为空的卡、图到了再写回 content，
 *    于是"我刚点下生成"这一瞬间撞上 409 时，本地永远比服务端多一张空卡 —— 按老判据每次都要
 *    弹窗保命，可那张卡除了等待什么都没装（2026-10-03 admin 单标签页连撞 5 次全是这样）。
 *
 * 方向性很重要，两条规则不对称：
 * - 本地**多**出占位卡 → 不算冲突（静默采纳版本号，下一次保存这张卡照样落库，不丢东西）。
 * - 服务端**多**出任何卡（含占位卡）→ 算冲突。本地这份是落后的，写下去会把对方那张卡抹掉，
 *   必须让用户先看见。真素材（有 content/storageKey 的节点）与连线的增删同理，两个方向都算。
 */

type SignatureNode = { id?: string; type?: string; metadata?: { content?: string; storageKey?: string } | null };
type SignatureConnection = { id?: string; fromNodeId?: string; toNodeId?: string };
export type SignatureDoc = { nodes?: SignatureNode[]; connections?: SignatureConnection[] } | null | undefined;

/** 这张卡有没有装东西（素材地址或本地缓存键）。空串、undefined 都算"还只是个壳"。 */
function hasMaterial(node: SignatureNode): boolean {
    return Boolean(node?.metadata?.content || node?.metadata?.storageKey);
}

function nodeKey(node: SignatureNode): string {
    return `${node?.id || ""}:${node?.metadata?.content || node?.metadata?.storageKey || ""}`;
}

/**
 * 全部内容身份（含空卡）。用于"逐字节等价"这种最严的判断。
 * 刻意**不含** viewport、标题、坐标、缩放顺序。
 */
export function contentSignature(doc: SignatureDoc): string {
    const nodes = (doc?.nodes || []).map(nodeKey).sort();
    const connections = connectionKeys(doc);
    return `${nodes.join(",")}#${connections.join(",")}`;
}

/** 只算真劳动：有内容的节点 + 连线。空占位卡 / error 卡 / 组壳都不在里面。 */
export function materialSignature(doc: SignatureDoc): string {
    const nodes = (doc?.nodes || []).filter(hasMaterial).map(nodeKey).sort();
    return `${nodes.join(",")}#${connectionKeys(doc).join(",")}`;
}

function connectionKeys(doc: SignatureDoc): string[] {
    return (doc?.connections || [])
        .map((connection) => `${connection?.id || ""}:${connection?.fromNodeId || ""}>${connection?.toNodeId || ""}`)
        .sort();
}

/** 服务端有、本地没有的节点 id —— 这些是本地一写就会抹掉的东西。 */
export function nodeIdsOnlyOnServer(local: SignatureDoc, server: SignatureDoc): string[] {
    const localIds = new Set((local?.nodes || []).map((node) => node?.id || ""));
    return (server?.nodes || []).map((node) => node?.id || "").filter((id) => !localIds.has(id));
}

/**
 * 一次 409 到底要不要打扰用户。
 *
 * - `'same'`       真素材两边一致，且本地没落后 → 只是版本号被顶旧（自撞、视口竞争都走这条），静默采纳。
 * - `'conflict'`   本地确实有对方没有的真素材，或者对方有本地没有的卡 → 两份都是劳动，保住两边。
 */
export function classifyConflict(local: SignatureDoc, server: SignatureDoc): 'same' | 'conflict' {
    if (materialSignature(local) !== materialSignature(server)) return 'conflict';
    // 真素材相同，但对方手里有本地没有的卡（哪怕是一张空卡）：本地是落后的那份，不能静默覆盖。
    return nodeIdsOnlyOnServer(local, server).length ? 'conflict' : 'same';
}

/** 两份文档在内容上是否等价（顺序、视口、标题差异不算差异；空占位卡也不算差异）。 */
export function sameContent(a: SignatureDoc, b: SignatureDoc): boolean {
    return classifyConflict(a, b) === 'same';
}
