import axios from "axios";

export type ApiParams = Record<string, string | string[] | number | number[] | undefined>;

// 本项目 server 响应格式：成功 { ok: true, ...数据 }，失败 { ok: false, error }。
// 认证走 HttpOnly cookie（ccs_session），同源请求自动携带，无需 Bearer token。
type ApiEnvelope = {
    ok: boolean;
    error?: string;
};

export function compactApiParams(params: ApiParams) {
    return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== "" && value !== undefined && (!Array.isArray(value) || value.length > 0))) as ApiParams;
}

export function serializeApiParams(params?: ApiParams) {
    const queryParams = new URLSearchParams();
    for (const [key, value] of Object.entries(params || {})) {
        if (value === undefined) continue;
        if (Array.isArray(value)) value.forEach((item) => queryParams.append(key, String(item)));
        else queryParams.set(key, String(value));
    }
    return queryParams;
}

export async function apiGet<T>(url: string, params?: ApiParams, _token?: string) {
    return apiRequest<T>({
        url,
        method: "GET",
        params: params || undefined,
    });
}

export async function apiPost<T>(url: string, body?: unknown, _token?: string) {
    return apiRequest<T>({
        url,
        method: "POST",
        data: body ?? {},
    });
}

export async function apiPut<T>(url: string, body?: unknown, _token?: string) {
    return apiRequest<T>({
        url,
        method: "PUT",
        data: body ?? {},
    });
}

export async function apiPatch<T>(url: string, body?: unknown, _token?: string) {
    return apiRequest<T>({
        url,
        method: "PATCH",
        data: body ?? {},
    });
}

export async function apiDelete<T>(url: string, _token?: string) {
    return apiRequest<T>({
        url,
        method: "DELETE",
    });
}

// ==== 二进制原始接口 ====
// GET /api/fs/raw/:id 直接返回 blob 二进制（非 JSON 信封），
// 供资产层取回原始文件字节（裁剪/遮罩/导出/生成入参）。
export async function apiGetRaw(url: string) {
    let response;
    try {
        response = await axios.request<Blob>({
            url,
            method: "GET",
            responseType: "blob",
            withCredentials: true,
            validateStatus: () => true,
        });
    } catch {
        throw new Error("接口连接失败，请确认后端服务已启动");
    }
    if (response.status < 200 || response.status >= 300) {
        // 非 2xx（如 404 节点不存在、403 无权限）作为失败信号抛出。
        throw new Error(`请求失败(${response.status})`);
    }
    return response.data as Blob;
}

// PUT /api/fs/raw/:id?name=... ：整体覆盖/新建一个文件节点。
// body 为原始字节，Content-Type 由调用方指定（服务器据此落 mime）。
// 响应为 JSON 信封 { ok, node }，剥离信封后返回 publicNode。
export async function apiPutRaw<T = Record<string, unknown>>(url: string, blob: Blob, contentType: string, name?: string, options?: { signal?: AbortSignal }) {
    const separator = url.includes("?") ? "&" : "?";
    const target = name ? `${url}${separator}name=${encodeURIComponent(name)}` : url;
    let response;
    try {
        response = await axios.request<ApiEnvelope>({
            url: target,
            method: "PUT",
            data: blob,
            headers: { "Content-Type": contentType || "application/octet-stream" },
            withCredentials: true,
            validateStatus: () => true,
            signal: options?.signal,
        });
    } catch {
        throw new Error("接口连接失败，请确认后端服务已启动");
    }
    const payload = response.data as ApiEnvelope;
    if (response.status < 200 || response.status >= 300 || payload.ok !== true) {
        throw new Error(payload.error || "请求失败");
    }
    const { ok: _ok, error: _error, ...data } = payload as Record<string, unknown>;
    return data as T;
}

/**
 * 落库上传的退避重试（最多 3 趟：即时 / +1.5s / +5s）。
 *
 * 为什么必须有：隧道上行实测 25–37KB/s，超分产物动辄 10–20MB，一次抖动就整段失败。改造前
 * `uploadImage` 把这个失败**静默 catch**、退回本机 blob 地址，随后写库时又把它伪造成
 * `/api/fs/raw/<id>` —— 于是画布上留下「卡片在、图空白」的空引用（2026-09 全站 21 处，
 * 服务端从头到尾没收到过那些字节）。PUT 是按 id 覆盖写、天然幂等，重试不会堆重复节点。
 * 用户主动取消（signal）不再重试：他把这一条判死了，不该再占隧道上行。
 */
const PUT_RAW_RETRY_DELAYS_MS = [1500, 5000];

export async function apiPutRawWithRetry<T = Record<string, unknown>>(url: string, blob: Blob, contentType: string, name?: string, options?: { signal?: AbortSignal }) {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await apiPutRaw<T>(url, blob, contentType, name, options);
        } catch (error) {
            if (axios.isCancel(error) || options?.signal?.aborted || attempt >= PUT_RAW_RETRY_DELAYS_MS.length) throw error;
            await new Promise((resolve) => setTimeout(resolve, PUT_RAW_RETRY_DELAYS_MS[attempt]));
        }
    }
}

async function apiRequest<T>(config: { url: string; method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; params?: ApiParams; data?: unknown }) {
    let response;
    try {
        response = await axios.request<ApiEnvelope>({
            url: config.url,
            method: config.method,
            params: config.params,
            paramsSerializer: { serialize: (params) => serializeApiParams(params as ApiParams).toString() },
            data: config.data,
            withCredentials: true,
            validateStatus: () => true,
        });
    } catch {
        throw new Error("接口连接失败，请确认后端服务已启动");
    }

    const result = response.data;
    if (!result || typeof result !== "object") {
        throw new Error(response.status === 404 ? "接口不存在，请确认后端服务已启动" : "接口返回异常，请稍后重试");
    }

    const payload = result as ApiEnvelope;
    if (response.status < 200 || response.status >= 300 || payload.ok !== true) {
        const err = new Error(payload.error || "请求失败") as Error & { status?: number; data?: unknown };
        err.status = response.status;
        err.data = payload;
        throw err;
    }

    // 数据字段与 ok/error 平铺在同一层，剥离信封字段后整体作为 data 返回。
    const { ok: _ok, error: _error, ...data } = payload as Record<string, unknown>;
    return data as T;
}
