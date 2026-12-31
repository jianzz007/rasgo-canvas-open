import { useRef } from "react";

/**
 * 三个 3D 预览舞台（转面 / 打光 / 全景查看）共享的基础设施。
 *
 * 两条本机实测过的硬约束（AGENTS §3.5.1 / §3.5.5）在这里统一兜：
 * 1. 内嵌浏览器里 requestAnimationFrame 可能一次都不回调 —— 渲染调度用 rAF 优先，
 *    300ms 看门狗发现没跑就永久切换 setTimeout(16ms)；正常浏览器零差异。
 * 2. ResizeObserver 同样可能不回调 —— 尺寸观察在它之外叠加 window resize + 500ms 轮询。
 * 全部按需渲染（参数变/拖动才渲染一帧），没有常驻动画循环，主线程开销与既有画布一致。
 */

export type RenderScheduler = () => void;

export function createRenderScheduler(render: () => void): RenderScheduler {
    let scheduled = false;
    let rafBroken = false;
    let watchdog = 0;
    const tick = () => {
        scheduled = false;
        render();
    };
    return () => {
        if (scheduled) return;
        scheduled = true;
        if (rafBroken) {
            window.setTimeout(tick, 16);
            return;
        }
        requestAnimationFrame(tick);
        // 看门狗：rAF 在内嵌浏览器里可能永不回调。300ms 后还挂着 scheduled 就判定 rAF 失效，
        // 立即执行本次渲染并永久切换到 setTimeout 通道。
        window.clearTimeout(watchdog);
        watchdog = window.setTimeout(() => {
            if (scheduled) {
                rafBroken = true;
                tick();
            }
        }, 300);
    };
}

/** 尺寸观察：ResizeObserver（正常浏览器即时）+ window resize + 500ms 轮询（内嵌浏览器兜底）。 */
export function observeStageSize(element: HTMLElement, onChange: () => void): () => void {
    let lastWidth = 0;
    let lastHeight = 0;
    const check = () => {
        const width = element.clientWidth;
        const height = element.clientHeight;
        if (width !== lastWidth || height !== lastHeight) {
            lastWidth = width;
            lastHeight = height;
            if (width && height) onChange();
        }
    };
    const observer = new ResizeObserver(check);
    observer.observe(element);
    window.addEventListener("resize", check);
    const poll = window.setInterval(check, 500);
    check();
    return () => {
        observer.disconnect();
        window.removeEventListener("resize", check);
        window.clearInterval(poll);
    };
}

/** 稳定引用（effect 闭包里读最新值用），形态是 { current }，每渲染帧更新。 */
export function useStableRef<T>(value: T): { current: T } {
    const ref = useRef(value);
    ref.current = value;
    return ref;
}
