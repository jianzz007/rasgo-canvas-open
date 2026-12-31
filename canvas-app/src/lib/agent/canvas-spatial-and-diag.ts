/**
 * 画布空间语境标注 & 生成失败人话诊断（纯函数，零 React/store 依赖，可直接 esbuild → node 单测）。
 *
 * Phase B（2026-12-23）：
 * 1. 让 Agent 听懂画布上的空间/状态口语指代（「左边那张」「刚才那两张」「我选中的」「分镜组里的」）；
 * 2. 生成失败时把生硬的底层/上游错误翻译成结构化人话原因 + 补救建议，供 Agent 直接向用户解释。
 */

export type SpatialNodeInput = {
    id: string;
    type: string;
    title?: string;
    position: { x: number; y: number };
    width?: number;
    height?: number;
    metadata?: { groupId?: string };
};

export type NodeSpatialHint = {
    isSelected?: true;
    isRecent?: true;
    groupTitle?: string;
    positionHint?: string;
};

/**
 * 为画布节点计算轻量空间与上下文语义标注：
 * - `isSelected`: 是否处于当前选中态；
 * - `isRecent`: 是否属于最近刚生成的产物（前 4 个）；
 * - `groupTitle`: 所属分组标题；
 * - `positionHint`: 在画布整体内容边界中的 3x3 相对方位（左上/左侧/中央/右下等）。
 */
export function computeSpatialHints(
    nodes: readonly SpatialNodeInput[],
    selectedNodeIds: readonly string[],
    latestGeneratedIds: readonly string[],
): Map<string, NodeSpatialHint> {
    const result = new Map<string, NodeSpatialHint>();
    if (!nodes.length) return result;

    const selectedSet = new Set(selectedNodeIds);
    const recentSet = new Set(latestGeneratedIds.slice(0, 4));
    const groupTitleById = new Map<string, string>();
    for (const node of nodes) {
        if (node.type === "group" && node.title?.trim()) {
            groupTitleById.set(node.id, node.title.trim());
        }
    }

    // 仅基于非 group 节点计算整体空间分布（避免大组框扭曲边界）
    const spatialNodes = nodes.filter((node) => node.type !== "group");
    const centers = spatialNodes.map((node) => ({
        id: node.id,
        cx: node.position.x + (node.width || 300) / 2,
        cy: node.position.y + (node.height || 240) / 2,
    }));

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const item of centers) {
        if (item.cx < minX) minX = item.cx;
        if (item.cx > maxX) maxX = item.cx;
        if (item.cy < minY) minY = item.cy;
        if (item.cy > maxY) maxY = item.cy;
    }
    const spanX = maxX - minX;
    const spanY = maxY - minY;
    const centerMap = new Map(centers.map((item) => [item.id, item]));

    const resolvePositionHint = (nodeId: string): string | undefined => {
        if (spatialNodes.length < 2) return undefined;
        const c = centerMap.get(nodeId);
        if (!c) return undefined;
        const hasX = spanX >= 80;
        const hasY = spanY >= 80;
        if (!hasX && !hasY) return undefined;

        const col = !hasX ? 1 : (c.cx - minX) / spanX < 0.33 ? 0 : (c.cx - minX) / spanX > 0.67 ? 2 : 1;
        const row = !hasY ? 1 : (c.cy - minY) / spanY < 0.33 ? 0 : (c.cy - minY) / spanY > 0.67 ? 2 : 1;

        if (hasX && !hasY) return col === 0 ? "左侧" : col === 2 ? "右侧" : "中间";
        if (!hasX && hasY) return row === 0 ? "上方" : row === 2 ? "下方" : "中间";

        const grid = [
            ["左上", "中上", "右上"],
            ["左侧", "中央", "右侧"],
            ["左下", "中下", "右下"],
        ];
        return grid[row][col];
    };

    for (const node of nodes) {
        const hint: NodeSpatialHint = {};
        if (selectedSet.has(node.id)) hint.isSelected = true;
        if (recentSet.has(node.id)) hint.isRecent = true;
        const groupId = node.metadata?.groupId;
        if (groupId && groupTitleById.has(groupId)) {
            hint.groupTitle = groupTitleById.get(groupId);
        }
        const posHint = resolvePositionHint(node.id);
        if (posHint) hint.positionHint = posHint;

        if (Object.keys(hint).length > 0) {
            result.set(node.id, hint);
        }
    }

    return result;
}

export type ErrorDiagnosis = {
    category: "canceled" | "safety" | "quota" | "rate_limit" | "model_or_param" | "reference_image" | "timeout" | "unknown";
    reason: string;
    suggestion: string;
};

/**
 * 将画布生成节点的底层错误详情归类为「人话原因 + 补救建议」，
 * 方便 Agent 直接向用户清晰解释并给出可执行下一步，而不是复读原始报错栈。
 */
export function diagnoseGenerationError(errorDetails: string): ErrorDiagnosis {
    const raw = String(errorDetails || "").trim();
    const extractedMessage = (() => {
        const match = raw.match(/"message"\s*:\s*"([^"]+)"/i);
        return match ? match[1] : "";
    })();
    const effective = extractedMessage || raw;
    const lower = effective.toLowerCase();

    if (/请求已取消|已取消|canceled|cancelled|abort(ed)?/i.test(effective)) {
        return {
            category: "canceled",
            reason: "该生成任务已被手动取消",
            suggestion: "如需继续生成，可以直接重新触发该节点或调整提示词后再试",
        };
    }

    if (/(safety|content[_\s-]?policy|policy\s*violation|sensitive|nsfw|prohibited|blocked\s*by|审核|违规|敏感|安全策略|内容政策)/i.test(effective)) {
        return {
            category: "safety",
            reason: "提示词或参考图触发了上游内容安全审核",
            suggestion: "建议改写可能敏感的词汇（如弱化写实人物/暴力/版权名描述）或更换参考图后重试",
        };
    }

    if (/(insufficient|quota|credit|balance|payment\s*required|\b402\b|积分不足|余额不足|额度不足|配额)/i.test(effective)) {
        return {
            category: "quota",
            reason: "当前账号积分或上游渠道额度不足",
            suggestion: "可以切换到低消耗模型、降低分辨率/时长，或补充额度后再试",
        };
    }

    if (/(\b429\b|rate\s*limit|too\s*many\s*requests|concurrency|throttl|限流|并发|请求过于频繁|系统繁忙)/i.test(effective)) {
        return {
            category: "rate_limit",
            reason: "上游服务当前限流或并发已满",
            suggestion: "建议稍等几秒后分批或单张重试",
        };
    }

    if (/(requires?\s+at\s+least\s+one\s+(?:image|audio|video|media|reference)|至少.{0,6}参考|不支持纯文生视频)/i.test(effective)) {
        return {
            category: "reference_image",
            reason: "当前模型不支持纯文生视频，需要至少提供 1 个参考素材",
            suggestion: "建议先连接或上传参考图/参考音频，或切换到支持纯文生视频的模型后重试",
        };
    }

    if (/(reference|image.*too\s*large|pixel|resolution|dimension|decode|corrupt|invalid\s*image|参考图|图片过大|分辨率超限|解码失败)/i.test(effective)) {
        return {
            category: "reference_image",
            reason: "参考图尺寸/格式不符合模型要求或读取失败",
            suggestion: "建议更换更清晰的标准格式参考图，或减少单次绑定的参考图数量",
        };
    }

    if (/(timeout|timed\s*out|\b504\b|\b502\b|gateway|network|fetch\s*failed|econnreset|超时|网络异常)/i.test(effective)) {
        return {
            category: "timeout",
            reason: "上游生成超时或网络波动",
            suggestion: "建议稍后重试；若是视频/高清图，可先缩短时长或降低清晰度测试",
        };
    }

    if (/(model.*not\s*found|invalid\s*model|unsupported|invalid\s*(size|aspect|duration|param)|invalid_scenepond_parameters|任务不存在|已过期|不支持|模型不存在|不符合产品参数要求)/i.test(raw) || (lower.includes("400") && /(model|size|aspect|seconds|duration)/i.test(effective))) {
        return {
            category: "model_or_param",
            reason: "所选模型名、画面比例或时长参数不被当前渠道支持",
            suggestion: "建议改用画布当前已启用的模型，并选择常见标准比例（如 16:9 / 3:4 / 1:1）或标准时长",
        };
    }

    return {
        category: "unknown",
        reason: effective ? `生成失败：${effective.slice(0, 120)}` : "生成过程中发生未知错误",
        suggestion: "可以检查当前节点模型配置后单独重试，或换一个模型再试",
    };
}
