import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import { estimateProgress, type LoadingKind } from "@/lib/canvas/loading-progress";
import { useThemeStore } from "@/stores/use-theme-store";

/**
 * 生成中节点的整卡铺底动效 + 右下角胶囊（链路文案 + 估算百分比）。
 *
 * 结构上只有三层：底纹点阵、扫光点阵（都在 CSS 里，见 `globals.css` 的
 * `.canvas-loading-backdrop`）、以及一枚 `.canvas-loading-pill`。点阵用 `radial-gradient` 平铺，
 * **不是几百个点 div** —— 一张卡两个伪元素，十几个节点同时生成也不会掉帧。
 *
 * 这里只负责两件 CSS 做不到的事：
 * 1. 把主题色注入 CSS 变量（主题是 JS token 对象，不是 CSS 变量）；
 * 2. 用 `setInterval` 心跳更新百分比。
 *
 * 为什么不用 `requestAnimationFrame`：内嵌浏览器里 rAF 不回调，项目已经踩过这个坑
 * （见 `生成节点流动背景方案-2026-09-20.md` 第 5 节）。百分比一秒一变，`setInterval`
 * 足够，也不需要跟着帧率走。
 *
 * 为什么百分比是估算值：技术栈里没有任何真实进度可读，详见 `loading-progress.ts`。
 *
 * 文案保留了链路区分（生成中 / 正在超分中 / 正在去背景），但**去掉了「12s」这个已用秒数**：
 * 有了百分比之后秒数是冗余信息，两个数字并排反而让人不知道该看哪个。
 */
export function CanvasNodeLoadingBackdrop({ startedAt, kind = "generate", onStartTiming }: { startedAt?: number; kind?: LoadingKind; onStartTiming?: () => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        // 老数据没有 `generationStartedAt` 时补写一次起点，此后计时不再漂移。
        // 与改造前 `LoadingLabel` 的行为一致 —— 计时起点必须挂在节点上，
        // 不能用组件挂载时刻：节点会随视口裁剪卸载重挂，否则会出现「看到 50s 又回到 0」。
        if (!startedAt) onStartTiming?.();
        setNow(Date.now());
        const id = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(id);
    }, [startedAt, onStartTiming]);

    const elapsed = startedAt ? Math.max(0, now - startedAt) : 0;
    const kindLabel =
        kind === "superResolve"
            ? t("canvas.node.superResolving")
            : kind === "matting"
              ? t("canvas.node.matting")
              : kind === "crop"
                ? t("canvas.node.cropping")
                : kind === "video"
                  ? t("canvas.node.generatingVideo")
                  : t("canvas.node.generating");

    /**
     * 只有拿得到（或能补出）计时起点时才显示百分比。
     *
     * 批量生成里每张图的槽位没有自己的开始时间 —— 强行显示就会是一个**冻在 0%** 的数字，
     * 比不显示更糟（看起来像卡死了）。改造前那版也是同样的处理：没有起点时只显示「生成中」。
     */
    const canTime = Boolean(startedAt) || Boolean(onStartTiming);

    return (
        // 变量必须挂在**包住胶囊的这个元素**上：`.canvas-loading-pill` 及其子元素才能继承到，
        // 挂在兄弟节点上会静默失效（`color: var(--x)` 在变量取不到时退化成继承色，不报错）。
        <div
            className="canvas-loading-backdrop"
            style={
                {
                    // 底纹点色与画布网格同源（`canvas.dot`），这样卡片纹理和画布是一套语言。
                    "--loading-dot": theme.canvas.dot,
                    "--loading-wave": theme.node.loadingWave,
                    "--loading-label": theme.node.activeStroke,
                    "--loading-pill-line": theme.node.loadingPillLine,
                    "--loading-pill-fill": theme.node.loadingPillFill,
                } as React.CSSProperties
            }
        >
            <div className="canvas-loading-pill">
                <span>{kindLabel}</span>
                {canTime ? (
                    <>
                        <span className="canvas-loading-pill-sep" />
                        <span className="canvas-loading-pill-percent">{estimateProgress(elapsed, kind)}%</span>
                    </>
                ) : null}
            </div>
        </div>
    );
}
