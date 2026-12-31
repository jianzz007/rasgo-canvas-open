/**
 * 画布项目列表的跨上下文变更广播。
 *
 * 背景（2026-11-02 用户报「首页改名后列表不更名，要刷新才显示」）：
 * 首页左侧列表、画布库（`/canvas`）、画布编辑器各自是独立的 JS 上下文 ——
 * 画布库可能以 iframe 形式嵌在首页主区里，再开一个标签页又是第三份。
 * zustand store 只在各自的 window 内存里，改名/删除/新建发生在哪一份，
 * 其它几份就完全不知情，只能等整页刷新重新拉取才「突然对了」。
 *
 * 这里用 BroadcastChannel 做同源广播（iframe 与多标签页都覆盖），
 * localStorage 的 storage 事件作兜底（BroadcastChannel 不可用时）。
 * 收到通知的一方自己决定怎么处理 —— 列表页重拉列表即可；
 * **编辑器页不要跟着 syncProjects**，那会把尚未落盘的本地编辑覆盖掉。
 */

const CHANNEL_NAME = "rasgo:canvas-projects";
const STORAGE_KEY = "rasgo:canvas-projects-changed";
/** 两种通道可能同时到达，去重窗口内只派发一次。 */
const DEDUPE_MS = 400;

type ProjectsChangedHandler = () => void;

const handlers = new Set<ProjectsChangedHandler>();

let channel: BroadcastChannel | null = null;
let bound = false;
let lastEmitAt = 0;

function emit() {
    const now = Date.now();
    if (now - lastEmitAt < DEDUPE_MS) return;
    lastEmitAt = now;
    for (const handler of [...handlers]) {
        try {
            handler();
        } catch (error) {
            console.warn("[projects-sync] 同步回调失败", error);
        }
    }
}

function ensureChannel() {
    if (bound) return channel;
    bound = true;
    if (typeof window === "undefined") return null;
    if (typeof BroadcastChannel !== "undefined") {
        try {
            channel = new BroadcastChannel(CHANNEL_NAME);
            channel.onmessage = (event) => {
                if (event.data?.type === "projects-changed") emit();
            };
        } catch {
            channel = null;
        }
    }
    // 兜底通道：BC 不可用，或某些嵌入环境下 BC 被切断时，storage 事件仍然跨窗口可见。
    window.addEventListener("storage", (event) => {
        if (event.key === STORAGE_KEY) emit();
    });
    return channel;
}

/**
 * 通知其它上下文「项目列表变了」。BroadcastChannel 不会回投给发送方，
 * 所以调用方自己的界面得先本地更新（store 里的乐观更新已经做了）。
 */
export function notifyProjectsChanged(source: string) {
    if (typeof window === "undefined") return;
    try {
        ensureChannel()?.postMessage({ type: "projects-changed", source, at: Date.now() });
    } catch {
        /* 广播失败不影响主流程 */
    }
    try {
        window.localStorage.setItem(STORAGE_KEY, `${Date.now()}:${source}`);
    } catch {
        /* 隐私模式下可能不可写 */
    }
}

/** 订阅其它上下文的变更通知，返回取消订阅函数。 */
export function subscribeProjectsChanged(handler: ProjectsChangedHandler) {
    ensureChannel();
    handlers.add(handler);
    return () => {
        handlers.delete(handler);
    };
}
