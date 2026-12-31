/**
 * 基于本地自然日（YYYY-MM-DD）的确定性随机洗牌工具：
 * - 同一天内多次刷新、翻页、切换筛选保持完全一致的顺序，避免重复与闪烁；
 * - 跨日自动换新种子，呈现新的随机排列。
 */
export function localDayKey(date: Date = new Date()): string {
    const m = `${date.getMonth() + 1}`.padStart(2, "0");
    const day = `${date.getDate()}`.padStart(2, "0");
    return `${date.getFullYear()}-${m}-${day}`;
}

export function seedFrom(text: string): number {
    let h = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

export function createRandom(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export function shuffleBySeed<T>(items: T[], seed: number): T[] {
    const out = [...items];
    const random = createRandom(seed);
    for (let i = out.length - 1; i > 0; i -= 1) {
        const j = Math.floor(random() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

export function shuffleForDay<T>(items: T[], dayKey: string = localDayKey()): T[] {
    return shuffleBySeed(items, seedFrom(dayKey));
}
