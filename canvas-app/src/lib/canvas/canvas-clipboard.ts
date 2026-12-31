import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";

/**
 * 画布剪贴板（Figma 式「私有 MIME 类型」方案）。
 *
 * 为什么不用 `navigator.clipboard.read()`：
 *   1. 它只在**安全上下文**存在（https 或 localhost）。同事从 `http://192.168.x.x:3230`
 *      进来时 `navigator.clipboard` 是 `undefined`，粘贴直接静默失效。
 *   2. 读剪贴板要权限，被拒时（点过「阻止」、页面失焦）只会在控制台报错，界面上毫无反馈。
 *   3. 最关键：它读不出「这份剪贴板是不是本应用写的」。于是只能靠内存里的一份快照猜，
 *      而内存快照不会失效 —— 在画布内复制过节点之后，用户去外面复制一张图再回来粘贴，
 *      贴出来的仍是那个旧节点（用户报的就是这个）。
 *
 * 现在的做法（与 Figma 一致）：复制节点时通过原生 `copy` 事件往系统剪贴板写一个
 * **私有 MIME 类型**；粘贴时通过原生 `paste` 事件读它。由此得到三个好处：
 *   - 剪贴板内容全局唯一、可被覆盖 —— 用户在外面复制了别的东西，私有类型就没了，
 *     自然走「系统剪贴板」分支，不会贴出旧节点；
 *   - `clipboardData` 不需要权限、不需要 https，局域网 http 下照样能用；
 *   - 全程同步，没有异步竞态。
 *
 * 不写 `text/plain`：画布节点没有合理的纯文本形态，写了会让「粘贴到输入框」出现一串 JSON。
 * 代价是粘贴到文本编辑器没有内容 —— 与 Figma 行为一致。
 */

/** 私有剪贴板类型。带应用前缀，避免与别家冲突。 */
export const CANVAS_CLIPBOARD_MIME = "application/x-infinite-canvas-nodes";

/** 载荷版本。将来节点结构变了可以据此做兼容。 */
export const CANVAS_CLIPBOARD_VERSION = 1;

export type CanvasClipboardPayload = {
    version: number;
    copiedAt: number;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
};

/** 组装载荷。节点/连线都做浅拷贝，避免后续编辑反向改到剪贴板里的那份。 */
export function buildCanvasClipboardPayload(nodes: CanvasNodeData[], connections: CanvasConnection[]): CanvasClipboardPayload {
    return {
        version: CANVAS_CLIPBOARD_VERSION,
        copiedAt: Date.now(),
        nodes: nodes.map((node) => ({ ...node, position: { ...node.position }, metadata: node.metadata ? { ...node.metadata } : undefined })),
        connections: connections.map((connection) => ({ ...connection })),
    };
}

/**
 * 把载荷写进系统剪贴板（在 `copy` 事件里调用，必须同步）。
 * 返回是否写入成功 —— 浏览器可能拒绝自定义类型，失败时调用方会退回内存快照。
 */
export function writeCanvasClipboard(dataTransfer: DataTransfer | null, payload: CanvasClipboardPayload) {
    if (!dataTransfer) return false;
    try {
        dataTransfer.setData(CANVAS_CLIPBOARD_MIME, JSON.stringify(payload));
        return Boolean(dataTransfer.getData(CANVAS_CLIPBOARD_MIME));
    } catch {
        return false;
    }
}

/** 从 `paste` 事件读载荷；不是本应用写的、或格式不认识时返回 null。 */
export function readCanvasClipboard(dataTransfer: DataTransfer | null): CanvasClipboardPayload | null {
    if (!dataTransfer) return null;
    let raw = "";
    try {
        raw = dataTransfer.getData(CANVAS_CLIPBOARD_MIME);
    } catch {
        return null;
    }
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as Partial<CanvasClipboardPayload>;
        if (!parsed || !Array.isArray(parsed.nodes) || !parsed.nodes.length) return null;
        return {
            version: Number(parsed.version) || CANVAS_CLIPBOARD_VERSION,
            copiedAt: Number(parsed.copiedAt) || 0,
            nodes: parsed.nodes,
            connections: Array.isArray(parsed.connections) ? parsed.connections : [],
        };
    } catch {
        return null;
    }
}

/**
 * 剪贴板里除私有类型外还有没有别的东西。
 *
 * 用来决定「读不到私有类型时该不该退回内存快照」：只有剪贴板**完全为空**才退 ——
 * 只要里面是别的内容（文件、文本），就说明用户在外面复制了东西，应当按内容处理。
 * 这条判断是修掉「旧节点劫持粘贴」的关键。
 */
export function hasForeignClipboardContent(dataTransfer: DataTransfer | null) {
    if (!dataTransfer) return false;
    try {
        return Array.from(dataTransfer.types || []).some((type) => type !== CANVAS_CLIPBOARD_MIME);
    } catch {
        return false;
    }
}

/** 剪贴板里的图片/视频/音频文件（按粘贴事件给出的顺序）。 */
export function clipboardMediaFiles(dataTransfer: DataTransfer | null) {
    if (!dataTransfer) return [];
    return Array.from(dataTransfer.files || []).filter((file) => file.type.startsWith("image/") || file.type.startsWith("video/") || file.type.startsWith("audio/"));
}

/** 剪贴板里的纯文本。 */
export function clipboardText(dataTransfer: DataTransfer | null) {
    if (!dataTransfer) return "";
    try {
        return dataTransfer.getData("text/plain") || "";
    } catch {
        return "";
    }
}

/**
 * 粘贴目标是不是「真的看得见」。
 *
 * 光有 `isClipboardEditableTarget` 不够：可编辑元素可以**留在 DOM 里但已经看不见**——
 * Agent 面板收起后不卸载（宽度收到 0 + overflow clip），聊天输入框还在；antd Modal 关闭后
 * 内容默认也保持挂载（display:none）。而画布背景点击是 `preventDefault` 的，浏览器不会把
 * 焦点从这些隐藏输入框里移走 —— 焦点一旦卡进去，Ctrl+V 的 paste 事件目标仍是它，
 * 粘贴就被一个看不见的输入框静默吞掉（用户视角：粘贴「间歇性失效」，刷新才恢复）。
 *
 * 判据（满足任一即算不可见）：display:none 等 `checkVisibility` 能看穿的隐藏、
 * 零尺寸（被收拢的面板）、整体落在视口外（面板收起后停靠边外侧）。
 * 可见的输入框永远在屏内且非零尺寸 —— 用户刚点过它才会往里粘。
 */
export function isElementRendered(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return true;
    try {
        if (typeof target.checkVisibility === "function" && !target.checkVisibility()) return false;
        const rect = target.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const viewportWidth = window.innerWidth || document.documentElement.clientWidth;
        const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
        if (rect.left >= viewportWidth || rect.top >= viewportHeight || rect.right <= 0 || rect.bottom <= 0) return false;
        return true;
    } catch {
        return true;
    }
}

/**
 * 粘贴目标是不是「本该由原生处理」的可编辑区域。
 *
 * 加了 document 级 `paste` 监听之后，往任何输入框粘贴都会冒泡上来 —— 不排除的话，
 * 往节点标题输入框粘一段文字会**同时**生成一个画布文本节点。弹窗同理：
 * 弹窗里粘贴落到背后的画布上会让人莫名其妙。
 */
export function isClipboardEditableTarget(target: EventTarget | null) {
    if (!(target instanceof Element)) return false;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
    return Boolean(target.closest("input,textarea,select,[contenteditable='true'],[contenteditable=''],[role='textbox'],.ant-modal,[data-canvas-shortcuts-ignore]"));
}
