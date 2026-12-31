/**
 * 分包加载失败兜底（2026-12-09）：每次重建会删掉旧分包（--emptyOutDir），停在旧版本的标签页
 * 再进一个没加载过的页面时会去要已不存在的 chunk —— 加载失败（或旧服务端回落 index.html 时表现为
 * React #306 空组件）。这里统一「自动刷新一次」换到新版本。
 *
 * 防死循环：sessionStorage 记上次自动刷新时间，10 分钟内只自动刷一次；超了就不再自动刷，
 * 让错误页展示原始报错 + 手动「重新加载」按钮（手动点不受此限制）。
 */
const RELOAD_AT_KEY = "rasgo:chunk-reload-at";
const RELOAD_WINDOW_MS = 10 * 60 * 1000;

// 不含 React #306：#306 是「组件解析成 undefined」，原因不一定是分包丢失，算进来会把真实错误藏在「页面版本已更新」后面。
const CHUNK_ERROR_RE =
    /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS|ChunkLoadError/i;

export function isChunkLoadError(error: unknown): boolean {
    const text = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? "");
    return CHUNK_ERROR_RE.test(text);
}

/** 10 分钟内未自动刷过则刷新并返回 true；已刷过（或 sessionStorage 不可用）返回 false，交给错误页。 */
export function reloadOnceForChunkError(): boolean {
    try {
        const last = Number(sessionStorage.getItem(RELOAD_AT_KEY) || 0);
        if (Date.now() - last < RELOAD_WINDOW_MS) return false;
        sessionStorage.setItem(RELOAD_AT_KEY, String(Date.now()));
    } catch {
        return false;
    }
    window.location.reload();
    return true;
}

/**
 * Vite 的动态 import 失败会派发 vite:preloadError。**不调 preventDefault**：Vite 文档里 preventDefault 会让这次
 * import 不再抛错而是解析成 undefined，React.lazy 拿到 undefined 就是 React #306，等于把真实报错换成 #306。
 * 这里只记原始报错并尝试自动刷新一次，错误照常抛给错误页。
 */
export function installChunkReloadGuard(): void {
    if (typeof window === "undefined") return;
    window.addEventListener("vite:preloadError", (event) => {
        const payload = (event as Event & { payload?: unknown }).payload;
        console.error("[chunk-reload] 分包预加载失败：", payload);
        reloadOnceForChunkError();
    });
}
