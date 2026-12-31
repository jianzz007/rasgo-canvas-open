import { apiDelete, apiGet, apiPut } from "@/services/api/request";

/**
 * 用户数据快照：让「配置 / 工作台历史」跟**账号**走，而不是跟**网址**走。
 *
 * 背景：localStorage / IndexedDB 按 origin 隔离 —— 同一账号在 `http://127.0.0.1:3230`
 * 配好的渠道、生图工作台历史，换到 `https://rasgoai.top` 打开就全没了。
 * 画布文档与素材 blob 本来就在服务端（按 owner_id 归属），不受影响；缺的就是这几块前端本地数据。
 *
 * ⚠️ **资产不在这里**（2026-09-19 起）：资产改用 `/api/user-assets`（见 `user-assets.ts`）。
 * 整份快照表达不了「增 / 删 / 改」，且空数组在 JS 里是真值 —— 前端 `if (snapshot.data)`
 * 会把「服务端存着 []」误判成「服务端有数据」，于是每次登录都用空数组覆盖本机资产库（事故根因）。
 * 域白名单里仍保留 `assets` 只为兼容旧记录读取，新代码不再写它。
 *
 * 服务端按**会话里的 user_id** 归属（URL 路径里没有用户 id），所以不存在越权读别人数据的可能。
 */
export type UserDataDomain = "config" | "assets" | "image-workbench" | "video-workbench" | "user-channels" | "asset-groups" | "node-quick-tools";
export type UserDataSnapshot<T> = {
    domain: UserDataDomain;
    /** 服务端尚无记录时为 null —— 调用方据此走「首次把本机数据上传上去」分支。 */
    data: T | null;
    updatedAt: string;
};

export async function fetchUserData<T>(domain: UserDataDomain) {
    return apiGet<UserDataSnapshot<T>>(`/api/user-data/${encodeURIComponent(domain)}`);
}

export async function saveUserData<T>(domain: UserDataDomain, data: T) {
    return apiPut<UserDataSnapshot<T>>(`/api/user-data/${encodeURIComponent(domain)}`, { data });
}

export async function deleteUserData(domain: UserDataDomain) {
    return apiDelete<{ deleted: number }>(`/api/user-data/${encodeURIComponent(domain)}`);
}
