// Dashboard 专用 API（对齐 server canvasAppModel 契约；认证走 HttpOnly cookie）
//
// ⚠️ 这里**只放只读接口**。建/改名/删除一律走 `useCanvasStore`：
// 首页侧栏和画布页共用同一份 `projects` 内存表，绕开 store 只调 HTTP 会让两边各说一套 ——
// 2026-10-29 用户报的「首页新建未命名 → 首页改名 → 进画布还是未命名画布」就是这条：
// ① 首页改名只写库、没动 store 里那份，navigate 进画布读到的仍是旧名；
// ② 服务端改名只写 title 列、没写 doc_json 里的镜像，而编辑器按 doc 优先取值。
// 两个洞都已堵（服务端 renameDoc / withDocTitle + 前端 resolveProjectTitle），这个文件也不再提供
// 会绕开 store 的写接口，避免以后再被顺手用回去。
import { apiGet } from "@/services/api/request";

export interface CanvasAppProject {
    id: string;
    title: string;
    createdAt: number;
    updatedAt: number;
    doc: { nodes?: unknown[]; connections?: unknown[]; [k: string]: unknown } | null;
    /** `?summary=1` 下发的节点数（不读 doc 大列时用它，列表要显示）。 */
    nodeCount?: number;
    /** `?summary=1` 下发的连线数。 */
    connectionCount?: number;
    /** 置顶时间戳（ms，null/undefined 表示未置顶）。 */
    pinnedAt?: number | null;
}

export interface AuthUser {
    id: string;
    username: string;
    role?: string;
}

export async function listProjects() {
    const data = await apiGet<{ projects: CanvasAppProject[] }>("/api/canvas-app/projects");
    return data.projects || [];
}

export async function fetchAuthUser() {
    const data = await apiGet<{ user: AuthUser | null }>("/api/auth/status");
    return data.user;
}
