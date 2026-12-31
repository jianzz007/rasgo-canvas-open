/**
 * 有限并发地跑一批异步任务，按输入顺序返回结果。
 *
 * 为什么需要：浏览器对同一 host 的 HTTP/1.1 连接上限是 6，而多文件上传此前是**串行**的 ——
 * 每张图都要等上一张走完「请求 → 落盘 → 响应」整个往返。实测经 Cloudflare 隧道上传 4×1MB：
 * 串行 15.6–16.8s，4 路并发 4.1–8.9s。隧道本身没有变快，只是把等待叠起来了。
 *
 * 与 `Promise.all` 的区别：`Promise.all` 一次性把全部任务同时发出去，文件多时会打满连接池、
 * 把画布的缩略图/心跳请求全挤掉；这里限制同时在跑的数量。
 *
 * ⚠️ 单个任务抛错会**终止**整批（与 `Promise.all` 一致），需要「一张失败不影响其他张」的语义时
 * 请在 `task` 内部自行 catch。
 */
export async function mapWithConcurrency<T, R>(items: T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    if (!items.length) return results;
    // 并发数至少为 1：传 0 会让下面的 worker 一个都不启动，Promise.all 永远不 resolve。
    const workers = Math.max(1, Math.min(Math.floor(limit), items.length));
    let cursor = 0;
    await Promise.all(
        Array.from({ length: workers }, async () => {
            while (cursor < items.length) {
                const index = cursor++;
                results[index] = await task(items[index], index);
            }
        }),
    );
    return results;
}
