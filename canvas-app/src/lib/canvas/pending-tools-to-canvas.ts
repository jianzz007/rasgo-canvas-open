import type { SmartToolId } from "@/lib/tools/smart-tools-registry";
import type { SmartToolImageRef, SmartToolOutputImage } from "@/lib/tools/smart-tools-runner";

/**
 * 首页「智能工具」→ 新建画布的一次性交接荷载：
 * - 单图工具：自动在画布左侧放原图、右侧放结果图并连线；
 * - 智能分层：自动在画布左侧放原图、右侧创建 Group 编组 + N 个连线透明图层节点。
 */
export const PENDING_TOOLS_TO_CANVAS_KEY = "rasgo:pending-tools-to-canvas";

export type PendingToolsToCanvasPayload = {
    toolId: SmartToolId;
    title: string;
    source: SmartToolImageRef;
    outputs: SmartToolOutputImage[];
    model?: string;
};

export function writePendingToolsToCanvas(payload: PendingToolsToCanvasPayload) {
    try {
        sessionStorage.setItem(PENDING_TOOLS_TO_CANVAS_KEY, JSON.stringify(payload));
    } catch {
        /* 隐私模式等静默兜底 */
    }
}

export function consumePendingToolsToCanvas(): PendingToolsToCanvasPayload | null {
    try {
        const raw = sessionStorage.getItem(PENDING_TOOLS_TO_CANVAS_KEY);
        if (!raw) return null;
        sessionStorage.removeItem(PENDING_TOOLS_TO_CANVAS_KEY);
        const parsed = JSON.parse(raw) as PendingToolsToCanvasPayload;
        if (!parsed || !parsed.source?.url || !Array.isArray(parsed.outputs) || !parsed.outputs.length) {
            return null;
        }
        return parsed;
    } catch {
        return null;
    }
}
