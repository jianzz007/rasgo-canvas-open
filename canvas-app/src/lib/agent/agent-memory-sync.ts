import axios from "axios";

import { loadRawMemoryMap, onMemoryWrite, writeRawMemoryMap } from "@/lib/agent/agent-memory";
import { mergeMemoryMaps } from "@/lib/agent/agent-memory-merge";

/**
 * 项目记忆的跨设备同步（2026-10-25，用户拍板「记忆要跟账号走」）。
 * 走 /api/user-data/agent-memory 域（与配置/工作台历史同一服务端机制，8MB 上限对 ≤50 项目
 * ×4KB 的记忆绰绰有余）；合并语义 = 按项目桶 LWW（agent-memory-merge.ts）。
 *
 * 链路：登录后（session-init）pull 一次 → 与本机 merge → 两边谁变了就各写各的；
 * 之后本地任何写盘（onMemoryWrite）2.5s 防抖 push 全量。
 * 失败全部静默（同步是旁路，绝不影响对话与记忆的本地可用）；未登录不启动。
 */

const DOMAIN = "agent-memory";
const PUSH_DEBOUNCE_MS = 2500;

let started = false;
let pushTimer = 0;
let unsubscribeWrite: (() => void) | null = null;

export async function startAgentMemorySync(): Promise<void> {
    if (started) return;
    started = true;
    try {
        const response = await axios.get<{ data?: unknown }>(`/api/user-data/${DOMAIN}`, { withCredentials: true, timeout: 15_000, validateStatus: () => true });
        if (response.status === 200 && response.data?.data) {
            const { normalizeMemoryMap } = await import("@/lib/agent/agent-memory-merge");
            const remote = normalizeMemoryMap(response.data.data);
            const local = await loadRawMemoryMap();
            const { merged, localChanged, remoteChanged } = mergeMemoryMaps(local, remote);
            // 落库用 writeRaw（不触发写通知，避免 pull 回写又 push 一遍）。
            await writeRawMemoryMap(merged);
            if (remoteChanged) await pushMemoryMap(merged);
            if (localChanged) void 0; // 本机已在 merge 落库时更新；无需额外动作（内存页下次读取即新值）
        } else if (response.status === 200) {
            // 服务端还没有数据：把本机全量推上去（首次同步）。
            const local = await loadRawMemoryMap();
            if (Object.keys(local).length) await pushMemoryMap(local);
        }
    } catch {
        /* 未登录/网络失败：跳过本次 pull，本地写仍会尝试 push */
    }
    unsubscribeWrite?.();
    unsubscribeWrite = onMemoryWrite(() => schedulePush());
}

function schedulePush() {
    window.clearTimeout(pushTimer);
    pushTimer = window.setTimeout(() => {
        pushTimer = 0;
        void loadRawMemoryMap().then((map) => pushMemoryMap(map)).catch(() => undefined);
    }, PUSH_DEBOUNCE_MS);
}

async function pushMemoryMap(map: unknown): Promise<void> {
    try {
        await axios.put(`/api/user-data/${DOMAIN}`, { data: map }, { withCredentials: true, timeout: 15_000 });
    } catch {
        /* push 失败静默：下次本地写盘会再带一遍 */
    }
}

/** 登出时清状态（session-init 会重新调用 start）。 */
export function stopAgentMemorySync(): void {
    started = false;
    unsubscribeWrite?.();
    unsubscribeWrite = null;
    window.clearTimeout(pushTimer);
    pushTimer = 0;
}
