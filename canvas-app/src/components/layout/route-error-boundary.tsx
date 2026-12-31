import { useEffect } from "react";
import { isRouteErrorResponse, useRouteError } from "react-router-dom";

import { isChunkLoadError, reloadOnceForChunkError } from "@/lib/chunk-reload";

/** 路由级错误兜底：完整展示错误与堆栈（配合 sourcemap 可读），并提供一键重载。
 *  分包加载失败（旧标签页要已删的 chunk）先自动刷新一次换新版本，10 分钟内只自动刷一次防死循环。 */
export function RouteErrorBoundary() {
    const error = useRouteError();
    const chunkError = isChunkLoadError(error);
    useEffect(() => {
        if (chunkError) reloadOnceForChunkError();
    }, [chunkError]);
    const message = isRouteErrorResponse(error)
        ? `${error.status} ${error.statusText}`
        : error instanceof Error
            ? error.message
            : String(error);
    const stack = error instanceof Error ? (error.stack || "") : "";
    return (
        <div className="flex h-dvh flex-col items-center gap-4 overflow-auto bg-background p-8 text-foreground">
            <h1 className="text-lg font-semibold">{chunkError ? "页面版本已更新" : "页面出错了"}</h1>
            <p className="max-w-3xl whitespace-pre-wrap break-all font-mono text-xs text-neutral-500 dark:text-neutral-400">{message}</p>
            {stack ? (
                <pre className="max-w-4xl overflow-auto whitespace-pre-wrap break-all rounded-lg bg-neutral-100 p-3 font-mono text-[11px] leading-4 text-neutral-600 dark:bg-neutral-900 dark:text-neutral-300">{stack}</pre>
            ) : null}
            <button
                type="button"
                className="cursor-pointer rounded-lg bg-neutral-950 px-4 py-2 text-sm font-medium text-white transition hover:bg-neutral-700 dark:bg-white dark:!text-neutral-950 dark:hover:bg-neutral-200"
                onClick={() => window.location.reload()}
            >
                重新加载
            </button>
        </div>
    );
}
