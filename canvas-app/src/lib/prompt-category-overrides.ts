import type { PromptCategoryKey } from "./prompt-category";

/**
 * 提示词「显式分类覆盖表」：提示词 id → 分类。
 *
 * 派生分类（derivePromptCategory）**先查本表，命中即直接用**；未命中再走关键词规则。
 * 用途：当某条提示词被关键词判错时，直接在此登记其正确分类即可修正，
 * 不必改关键词词表、也不会波及其它条目。初始保持为空，按用户/审查反馈逐条补。
 *
 * 例：`"某个-id": "poster"` 表示这条固定归「海报」。
 */
export const PROMPT_CATEGORY_OVERRIDES: Record<string, PromptCategoryKey> = {};
