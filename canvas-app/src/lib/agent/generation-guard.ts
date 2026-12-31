/**
 * Agent 生图等待、产物归集与单轮防失控闸门（纯函数，无 DOM/store/i18n 依赖，可直接 node 单测）。
 *
 * 解决 2026-12-15 正式版实测事故（画布 x1CtGPYgUNLomVTH1X4-N 单轮生出 4 张图 + 跑 10 分钟不收手）：
 * 1. 对已有图片的节点执行 run_generation 时，画布管线不会原地覆盖，而是异步派生全新子节点；
 *    旧版 waitGenerationsSettled 只盯原节点（一直处于 success）导致 1.5s 提前返回旧图 URL，
 *    模型误判为「命中缓存没改掉」进而反复思考重画。
 * 2. collectGeneratedImages 旧版把原节点混在结果最前，模型 read_canvas_image 读到的仍是旧图。
 * 3. 单轮自主迭代只有提示词软约束、无代码硬闸门，且一刀切硬限制又会误伤多步技能（三视图/分镜）；
 *    TurnGenerationGuard 区分「同方向重复重试」与「多步依赖工作流」，既防失控又保技能体验。
 */

export const SPAWN_GRACE_MS = 15_000;
export const SINGLE_TURN_MAX_GENERATION_WAVES = 2;
export const MULTI_STEP_MAX_GENERATION_WAVES = 8;
export const MAX_SELF_RETRY_WAVES = 1;

export type PollNodeLite = {
    id: string;
    type?: string;
    status?: string;
};

/**
 * 轮询器判据：是否还需要继续等待生成完成。
 * - 动态把所有 `!beforeIds.has(node.id)` 的新派生子节点纳入监控；
 * - 若存在对「已有媒体内容的节点」发起的生成（必然派生子节点而非原地 loading），
 *   在新子节点尚未落到画布之前给 spawnGraceMs 宽限窗口（等参考图水合完成），绝不提前返回。
 */
export function shouldKeepWaitingForGenerations(params: {
    snapshotNodes: readonly PollNodeLite[];
    watchIds: readonly string[];
    beforeIds?: ReadonlySet<string>;
    existingMediaTargetIds?: ReadonlySet<string>;
    elapsedMs: number;
    spawnGraceMs?: number;
}): boolean {
    const { snapshotNodes, watchIds, beforeIds, existingMediaTargetIds, elapsedMs, spawnGraceMs = SPAWN_GRACE_MS } = params;
    const watchSet = new Set(watchIds);
    const spawned = beforeIds ? snapshotNodes.filter((node) => !beforeIds.has(node.id)) : [];

    for (const node of snapshotNodes) {
        if (!watchSet.has(node.id) && !(beforeIds && !beforeIds.has(node.id))) continue;
        if (node.status === "loading") return true;
    }

    if (existingMediaTargetIds && existingMediaTargetIds.size > 0 && beforeIds && spawned.length === 0 && elapsedMs < spawnGraceMs) {
        return true;
    }

    return false;
}

/**
 * 确定本轮生图回执与聊天附件应归集的节点 ID 列表：
 * - 当对「已有图节点」触发 run_generation 且画布派生出了新子节点（freshNodeIds 非空）时，
 *   剔除原本已有图的父节点，只返回新派生的子节点（加上其它新建空节点原位生成的目标），
 *   避免旧父图混入 generations/attachments 误导模型与用户。
 */
export function selectCollectedGenerationNodeIds(
    targetNodeIds: readonly string[],
    existingMediaTargetIds: ReadonlySet<string>,
    freshNodeIds: readonly string[],
): string[] {
    const hasFresh = freshNodeIds.length > 0;
    const keptTargets = hasFresh
        ? targetNodeIds.filter((id) => !existingMediaTargetIds.has(id))
        : [...targetNodeIds];
    return [...new Set([...freshNodeIds, ...keptTargets])].filter(Boolean);
}

/** 判断本轮是否属于多步依赖工作流（已加载技能包或用户明确要求分步/三视图/分镜等）。 */
export function isMultiStepGenerationRequest(text: string, hasSkillLoaded: boolean): boolean {
    if (hasSkillLoaded) return true;
    return /分镜|故事板|三视图|表情差分|多视图|套图|连环画|漫剧|短片分镜|连续.{0,4}段|先.{1,12}(?:生|画|出|做|建).{0,10}再.{1,12}(?:生|画|出|做)|storyboard|character\s+sheet|turnaround|multi-?step/i.test(
        text || "",
    );
}

const CN_COUNT_MAP: Record<string, number> = {
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
};

/**
 * 从用户原文解析显式要求的张数/版本数（如「出3张不同构图」「生成4个版本」「画两张海报」「3 images」）。
 * 排除 `@图2` / `图3` / `第2版` / `2K` / `3:4` 等引用、序数、分辨率或比例数字，避免误放宽。
 */
export function extractRequestedGenerationCount(text: string): number {
    const src = text || "";
    let max = 0;
    const cnRe = /(?<![\d第@图：:])([2-9]|[二两三四五六七八九])\s*(?:张|幅|套|组|幕|格|款|版(?:本)?|个(?:不同)?(?:方案|版本|方向|角度|构图|场景|镜头|变体|风格)|种(?:不同)?(?:构图|风格|方案|角度|版式|方向))/g;
    for (const match of src.matchAll(cnRe)) {
        const raw = match[1] || "";
        const n = CN_COUNT_MAP[raw] ?? Number(raw);
        if (Number.isFinite(n) && n >= 2) max = Math.max(max, n);
    }
    const enRe = /\b([2-9])\s+(?:different\s+)?(?:images?|pictures?|versions?|options?|variants?|angles?|posters?|shots?|frames?|panels?|layouts?|compositions?)\b/gi;
    for (const match of src.matchAll(enRe)) {
        const n = Number(match[1]);
        if (Number.isFinite(n) && n >= 2) max = Math.max(max, n);
    }
    return Math.min(max, MULTI_STEP_MAX_GENERATION_WAVES);
}

/** 计算本轮允许的最大生图批次数：多步技能 8 批；显式要求 N 张（N≥2）按 min(N+1, 8)；普通单图维持 2 批。 */
export function resolveTurnMaxGenerationWaves(text: string, hasSkillLoaded: boolean): number {
    if (isMultiStepGenerationRequest(text, hasSkillLoaded)) return MULTI_STEP_MAX_GENERATION_WAVES;
    const requested = extractRequestedGenerationCount(text);
    if (requested >= 2) return Math.min(requested + 1, MULTI_STEP_MAX_GENERATION_WAVES);
    return SINGLE_TURN_MAX_GENERATION_WAVES;
}

export type GenerationGateVerdict =
    | { allowed: true }
    | { allowed: false; reason: "self_retry_limit" | "turn_wave_limit"; waves: number; selfRetryWaves: number };

/**
 * 单轮生图防失控闸门（每轮 runWebAgentTurn 独立实例）：
 * - 同一目标节点被重复触发重绘 > 1 次，或对本轮刚生成的产物反复自我重试 > 1 次 → 拦截（技能/多图模式下同样拦截，防单步死循环）；
 * - 普通单图/改图任务：单轮最多 2 批（1 次初生成 + 最多 1 次硬伤重试）；
 * - 用户显式要求 N 张不同构图/版本（N≥2）：放宽至 min(N+1, 8) 批，避免模型串行逐张提交时被误拦；
 * - 多步依赖任务/技能包：放宽至 8 批，不误伤正常角色卡→三视图→分镜工作流。
 */
export class TurnGenerationGuard {
    private waves = 0;
    private selfRetryWaves = 0;
    private readonly existingTargetHits = new Map<string, number>();
    private readonly producedNodeIds = new Set<string>();

    checkBeforeGeneration(params: {
        targetNodeIds: readonly string[];
        existingMediaTargetIds: ReadonlySet<string>;
        isMultiStep: boolean;
        maxWaves?: number;
    }): GenerationGateVerdict {
        const { targetNodeIds, existingMediaTargetIds, isMultiStep } = params;
        const maxWaves = params.maxWaves ?? (isMultiStep ? MULTI_STEP_MAX_GENERATION_WAVES : SINGLE_TURN_MAX_GENERATION_WAVES);

        // 1. 同一个已有节点在同一轮内被反复重绘 ≥2 次（或已有 1 次自重试后再对本轮产物重试）→ 立刻拦截
        const hitsSameExistingTarget = targetNodeIds.some(
            (id) => existingMediaTargetIds.has(id) && (this.existingTargetHits.get(id) || 0) >= 1,
        );
        const retriesOwnOutput = targetNodeIds.some((id) => this.producedNodeIds.has(id));
        if (hitsSameExistingTarget || (retriesOwnOutput && this.selfRetryWaves >= MAX_SELF_RETRY_WAVES)) {
            return { allowed: false, reason: "self_retry_limit", waves: this.waves, selfRetryWaves: this.selfRetryWaves };
        }

        // 2. 总批次数上限（普通单图 2 批，多步/技能 8 批）
        if (this.waves >= maxWaves) {
            return { allowed: false, reason: "turn_wave_limit", waves: this.waves, selfRetryWaves: this.selfRetryWaves };
        }

        return { allowed: true };
    }

    recordGenerationResult(params: {
        targetNodeIds: readonly string[];
        existingMediaTargetIds: ReadonlySet<string>;
        producedNodeIds: readonly string[];
    }): void {
        const { targetNodeIds, existingMediaTargetIds, producedNodeIds } = params;
        const isRetryingOwnOutput = targetNodeIds.some((id) => this.producedNodeIds.has(id));
        const isRehittingExisting = targetNodeIds.some(
            (id) => existingMediaTargetIds.has(id) && (this.existingTargetHits.get(id) || 0) >= 1,
        );

        this.waves += 1;
        if (isRetryingOwnOutput || isRehittingExisting) {
            this.selfRetryWaves += 1;
        }
        for (const id of targetNodeIds) {
            if (existingMediaTargetIds.has(id)) {
                this.existingTargetHits.set(id, (this.existingTargetHits.get(id) || 0) + 1);
            }
        }
        for (const id of producedNodeIds) {
            if (id) this.producedNodeIds.add(id);
        }
    }

    stats() {
        return { waves: this.waves, selfRetryWaves: this.selfRetryWaves };
    }
}
