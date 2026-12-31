/**
 * 发送侧技能调用解析（技能中心 ⑤，2026-12-09 二把手拍板方案 B）。
 *
 * 口径：
 * - `$技能名` 标记：只认**已知技能名**精确匹配，按名字长度从长到短、取文本中最早出现的那个——
 *   与输入框胶囊显示（agent-chat-inline-tokens.ts 的 parseAgentInlineTokens）同一规则，
 *   保证「看到的胶囊」就是「实际载入的技能」。不再做双向 includes 模糊匹配，
 *   中文无空格（`$电影感静帧帮我出一张`）也不会把后文吞进名字；`$100元` 之类不会误触发。
 * - `/技能名`：只在开头匹配，名字后必须是空白或结尾；精确不中时，首个词作为关键字
 *   **只有唯一候选**（技能名包含该关键字）才命中，多个候选一律不载入，避免选错。
 * - 一句话里有多个技能标记时仍只载入一个（最早出现者），命中技能名的所有标记从用户请求里去掉。
 */

export type SkillInvocation<T extends { name: string }> = { skill: T; rest: string; via: "marker" | "slash" };

/** 把任意字符串转义成正则字面量（技能名可含 . ( ) + 等特殊字符）。 */
export function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function resolveSkillInvocation<T extends { name: string }>(text: string, skills: T[]): SkillInvocation<T> | null {
    const trimmed = text.trim();
    if (!trimmed) return null;
    const byLength = skills.filter((skill) => Boolean(skill.name)).sort((a, b) => b.name.length - a.name.length);
    if (!byLength.length) return null;

    if (trimmed.startsWith("/")) {
        const body = trimmed.slice(1);
        for (const skill of byLength) {
            if (!body.startsWith(skill.name)) continue;
            const next = body.charAt(skill.name.length);
            if (next === "" || /\s/.test(next)) {
                return { skill, rest: body.slice(skill.name.length).trim(), via: "slash" };
            }
        }
        const head = /^(\S+)(?:\s+([\s\S]*))?$/.exec(body);
        if (!head) return null;
        const keyword = head[1];
        const candidates = byLength.filter((skill) => skill.name.includes(keyword));
        if (candidates.length !== 1) return null;
        return { skill: candidates[0], rest: (head[2] || "").trim(), via: "slash" };
    }

    let best: { skill: T; index: number } | null = null;
    for (const skill of byLength) {
        const index = text.indexOf(`$${skill.name}`);
        // 同一位置命中多个（名字互为前缀）时，byLength 已按长度降序，严格小于保住最长者
        if (index >= 0 && (!best || index < best.index)) best = { skill, index };
    }
    if (!best) return null;
    const rest = text
        .split(`$${best.skill.name}`)
        .join(" ")
        .replace(/[ \t]{2,}/g, " ")
        .trim();
    return { skill: best.skill, rest, via: "marker" };
}
