import { useEffect, useRef, useState } from "react";

/**
 * 流式正文的「节奏调度层」：网络到货的文本先扣在这里，按节拍往屏幕放。
 *
 * 对标 rare-ui streaming-response 的手感（2026-11-22 优化）：
 * - 只放完整单元（中文逐字、英文整词、emoji 整体），不出半截字；
 * - 单拍落 1~3 个单元 + 随机抖动，模拟真实模型的不匀速 burst；
 * - 句末（。！?…）停 240ms、逗号顿号停 90ms；
 * - 积压每满 16 个单元节奏翻倍：网络快就追平、断流后把余量快速放完，但绝不跳变。
 *
 * 中文没有空格，按空白切「词」会把整段当成一个单元——单元规则必须自切，
 * 不能依赖 streamdown 的 sep="word"。
 */

/** 平均放字速度（单元/秒）。网络持续快于它时由追赶机制自动跟上。 */
const SPEED = 8;
/** 单拍在 1 个基础单元外最多随机多落的个数（1 + rand(MAX_CHUNK)）。 */
const MAX_CHUNK = 3;
/** 积压每满这么多单元，节奏加快一倍（间隔除以 1 + backlog/CATCH_UP）。 */
const CATCH_UP = 16;
/** 句末标点停顿。 */
const SENTENCE_PAUSE_MS = 240;
/** 逗号/顿号停顿。 */
const CLAUSE_PAUSE_MS = 90;

const SENTENCE_TAIL = /[.!?。！？…]/;
const CLAUSE_TAIL = /[,;:、，；：]/;

/** 拉丁单词内可连续的字符（含连字符/撇号/下划线，让 well-known、don't 整体出现）。 */
function isLatinUnit(code: number): boolean {
    return (
        (code >= 97 && code <= 122) || // a-z
        (code >= 65 && code <= 90) || // A-Z
        (code >= 48 && code <= 57) || // 0-9
        code === 45 ||
        code === 39 ||
        code === 95
    ); // - ' _
}

function isWhitespace(code: number): boolean {
    return code === 32 || (code >= 9 && code <= 13) || code === 0xa0 || code === 0x3000;
}

/** 该单元末字符对应的停顿：句末长停、逗号顿号短停、其余不停。 */
export function unitPauseMs(tail: string): number {
    if (SENTENCE_TAIL.test(tail)) return SENTENCE_PAUSE_MS;
    if (CLAUSE_TAIL.test(tail)) return CLAUSE_PAUSE_MS;
    return 0;
}

/**
 * 文本的「单元」结束位置表：CJK 逐字、拉丁连续串整词、emoji（代理对/ZWJ 序列）整体、
 * 其余标点符号单字。流式期间（final=false）扣住结尾的半截单元不出；
 * 收尾（final=true）把 text.length 也作为一个边界放出去。
 */
export function unitEnds(text: string, final: boolean): number[] {
    const ends: number[] = [];
    const len = text.length;
    let i = 0;
    while (i < len) {
        const code = text.charCodeAt(i);
        if (isWhitespace(code)) {
            i += 1;
            continue;
        }
        if (isLatinUnit(code)) {
            i += 1;
            while (i < len && isLatinUnit(text.charCodeAt(i))) i += 1;
        } else {
            // 非 Latin：单字符（代理对整体），ZWJ 连接的 emoji 序列并入同一单元。
            i += code >= 0xd800 && code <= 0xdbff && i + 1 < len ? 2 : 1;
            for (;;) {
                const glue = text.charCodeAt(i);
                if (glue !== 0x200d || i + 1 >= len) break;
                i += 1;
                const next = text.charCodeAt(i);
                i += next >= 0xd800 && next <= 0xdbff && i + 1 < len ? 2 : 1;
            }
        }
        if (i < len || final) {
            ends.push(i);
        }
    }
    return ends;
}

/**
 * 返回当前应显示的前缀：streaming 时按节拍追赶 text；streaming 结束后由追赶
 * 机制快速放完余量（不跳变）；挂载时已是全文的历史消息不重放；
 * 内容被整体替换（非追加式变更）时整段直出。
 */
/** 从指定起点增量推进单元结束位置表（仅扫描新增文本尾巴，避免流式期间 O(L²) 全量重扫）。 */
function appendUnitEnds(text: string, startIndex: number, ends: number[], final: boolean): void {
    const len = text.length;
    let i = startIndex;
    while (i < len) {
        const code = text.charCodeAt(i);
        if (isWhitespace(code)) {
            i += 1;
            continue;
        }
        if (isLatinUnit(code)) {
            i += 1;
            while (i < len && isLatinUnit(text.charCodeAt(i))) i += 1;
        } else {
            i += code >= 0xd800 && code <= 0xdbff && i + 1 < len ? 2 : 1;
            for (;;) {
                const glue = text.charCodeAt(i);
                if (glue !== 0x200d) break;
                if (i + 1 >= len) {
                    // 流式期间结尾正好落在 ZWJ (0x200d) 上：扣住整个 emoji 序列等后续码元，避免切半个家庭 emoji。
                    if (!final) return;
                    break;
                }
                i += 1;
                const next = text.charCodeAt(i);
                i += next >= 0xd800 && next <= 0xdbff && i + 1 < len ? 2 : 1;
            }
        }
        if (i < len || final) {
            ends.push(i);
        }
    }
}

export function useStreamPacer(text: string, streaming: boolean): string {
    // 挂载时已有多少显示多少（历史消息/面板重挂不重放动画）。
    const [shown, setShown] = useState(() => text.length);
    const endsRef = useRef<number[]>(unitEnds(text, true));
    const scannedRef = useRef(text.length);
    const count = useRef(endsRef.current.length);
    const wait = useRef(0);
    const seen = useRef(text);
    const reduced = useRef<boolean | null>(null);
    if (reduced.current === null) {
        reduced.current = typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    }

    useEffect(() => {
        const revealAll = () => {
            seen.current = text;
            const full = unitEnds(text, true);
            endsRef.current = full;
            scannedRef.current = text.length;
            count.current = full.length;
            setShown(text.length);
        };
        // 非追加式变更（重生成/编辑导致前缀对不上）：不做节奏，整段直出。
        if (!text.startsWith(seen.current) || reduced.current) {
            revealAll();
            return;
        }
        // 增量追加单元边界：若上次因 streaming 扣住了末尾未完单元，从上一完整单元之后续扫即可。
        if (text.length < scannedRef.current) {
            endsRef.current = unitEnds(text, !streaming);
            scannedRef.current = text.length;
        } else {
            const lastComplete = endsRef.current[endsRef.current.length - 1] ?? 0;
            // 若新到达字符在上一完整边界处出现 ZWJ (0x200d)，说明跨包续接了复合 emoji，回退重扫最后 1 个单元。
            if (endsRef.current.length > 0 && text.charCodeAt(lastComplete) === 0x200d) {
                endsRef.current.pop();
            }
            const resumeFrom = endsRef.current[endsRef.current.length - 1] ?? 0;
            if (text.length > resumeFrom || !streaming) {
                if (resumeFrom < text.length) {
                    appendUnitEnds(text, resumeFrom, endsRef.current, !streaming);
                    scannedRef.current = text.length;
                } else if (!streaming && endsRef.current[endsRef.current.length - 1] !== text.length && text.trim().length > 0) {
                    appendUnitEnds(text, Math.min(resumeFrom, text.length), endsRef.current, true);
                }
            }
        }
        const ends = endsRef.current;
        let frame = 0;
        let last = performance.now();
        const tick = (now: number) => {
            // 后台标签页回来时一次性扣掉大间隔（封顶 100ms），避免瞬间放完。
            wait.current -= Math.min(now - last, 100);
            last = now;
            while (wait.current <= 0 && count.current < ends.length) {
                const backlog = ends.length - count.current;
                const chunk = 1 + Math.floor(Math.random() * MAX_CHUNK) + Math.floor(backlog / CATCH_UP);
                count.current = Math.min(ends.length, count.current + chunk);
                const tail = text[ends[count.current - 1] - 1] ?? "";
                const gap = ((chunk * 1000) / Math.max(SPEED, 1)) * (0.5 + Math.random());
                wait.current += (gap + unitPauseMs(tail)) / (1 + backlog / CATCH_UP);
            }
            const end = ends[count.current - 1] ?? 0;
            seen.current = text.slice(0, end);
            setShown(end);
            if (count.current < ends.length) {
                frame = requestAnimationFrame(tick);
            }
        };
        if (count.current < ends.length) {
            frame = requestAnimationFrame(tick);
        }
        return () => cancelAnimationFrame(frame);
    }, [text, streaming]);

    return text.slice(0, shown);
}
