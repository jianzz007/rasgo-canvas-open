import type { CanvasNodeMetadata } from "@/types/canvas";

/**
 * 首页（Dashboard 创作页）「图片 / 视频」模式 → 画布的交接负载。
 *
 * 提交时 Dashboard 先 `useCanvasStore.createProject()` 建好项目，把这份 payload 写进
 * sessionStorage，再 navigate 到 `/canvas/<id>?mode=nodegen`；画布页挂载后
 * `consumePendingNodeGen()` 取走（读+清，StrictMode 双挂载/刷新都幂等），
 * 用 `createCanvasNode` 落一个对应类型的空节点并经 `generateNodeRef` 触发既有生成管线。
 *
 * `metadata` 直接用**画布节点 metadata 键**（图片 quality/resolution/size/background/count、
 * 视频 size/vquality/seconds/generateAudio/watermark/videoTier/videoVeda/videoSeed/videoRefMode、
 * 两类通用的 uploadedImages），不设中间格式 —— `buildGenerationConfig` 原样消费，避免两套键名漂移。
 * 模型走 `model + modelExplicit`，让 `nodeModelOverride` 认「用户在首页手动选过」。
 */
export const PENDING_NODE_GEN_KEY = "rasgo:pending-node-gen";

export type PendingNodeGenKind = "image" | "video";

export type PendingNodeGenPayload = {
    kind: PendingNodeGenKind;
    prompt: string;
    /** 首页选的模型（渠道::模型 原值）；空/缺省 = 跟随偏好默认。 */
    model?: string;
    metadata: CanvasNodeMetadata;
};

export function writePendingNodeGen(payload: PendingNodeGenPayload) {
    try {
        sessionStorage.setItem(PENDING_NODE_GEN_KEY, JSON.stringify(payload));
    } catch {
        /* sessionStorage 不可用（隐私模式等）时静默：画布侧只会看到空 payload，不建节点不生成 */
    }
}

/** 读走并清掉负载；没有或内容非法（kind 不对 / prompt 为空）都返回 null。 */
export function consumePendingNodeGen(): PendingNodeGenPayload | null {
    try {
        const raw = sessionStorage.getItem(PENDING_NODE_GEN_KEY);
        if (!raw) return null;
        sessionStorage.removeItem(PENDING_NODE_GEN_KEY);
        const payload = JSON.parse(raw) as PendingNodeGenPayload;
        if (!payload || (payload.kind !== "image" && payload.kind !== "video")) return null;
        if (!payload.prompt?.trim()) return null;
        return payload;
    } catch {
        return null;
    }
}
