import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { App, Modal, Button } from "antd";
import { Bubble, Think } from "@ant-design/x";
import { XMarkdown } from "@ant-design/x-markdown";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import { useCopyText } from "@/hooks/use-copy-text";

type Theme = (typeof canvasThemes)[keyof typeof canvasThemes];

/**
 * Agent 消息气泡（Ant Design X 版）。
 *
 * B 计划：只替换「用户/助手文本气泡」这一层外壳，其余自有卡片
 * （工具卡 / 审批卡 / 计划卡 / 命令分组 / 画布引用 / 附件）保持原实现不变。
 *
 * - 用户消息：X Bubble（filled + end）
 * - 助手消息：X Bubble（outlined + start），contentRender 走 XMarkdown
 * - 思考过程：X Think，用流状态（streaming）判断「思考中/已完成」，
 *   替代原先基于文本精确匹配 + 计时的方案（后者是思考态卡顿的根因）
 */

export const AgentXBubble = memo(function AgentXBubble({
    role,
    text,
    streaming,
    theme,
    footer,
    children,
    contentClassName,
}: {
    role: "user" | "assistant";
    text: string;
    /** 是否仍在流式输出（由 message.streamId 推导） */
    streaming?: boolean;
    theme: Theme;
    footer?: ReactNode;
    /** 挂载在气泡内的额外内容（如附件缩略图、meta 行） */
    children?: ReactNode;
    contentClassName?: string;
}) {
    const isUser = role === "user";
    const renderAssistantMarkdown = useCallback(
        (content: string) => (
            <XMarkdown
                content={content}
                // 注意（踩坑）：不要传 enableAnimation——XMarkdown 的分词缓存遇到
                // 未闭合的代码围栏（``` ）会卡住不再 flush，导致回答被截断。
                // streaming 仅用于让内部正确处理未闭合片段的占位。
                streaming={{ hasNextChunk: Boolean(streaming) }}
                components={{ a: SafeMarkdownLink }}
                rootClassName="agent-x-markdown"
            />
        ),
        [streaming],
    );
    // 注意：X 的 Bubble 只渲染 content（children 会被忽略），
    // 因此正文必须走 content + contentRender；内容为空时 Bubble 不渲染 body，
    // 用零宽占位符兜底，避免「思考中」气泡整块消失。
    const bodyContent = text || "\u200b";
    return isUser ? (
        <Bubble
            placement="end"
            variant="filled"
            content={bodyContent}
            className={contentClassName}
            contentRender={(content: string) => <div className="whitespace-pre-wrap break-words">{content}</div>}
            footer={footer}
            styles={{ content: { background: theme.toolbar.panel, border: `1px solid ${theme.toolbar.border}`, color: theme.node.text } }}
        >
            {children}
        </Bubble>
    ) : (
        <Bubble
            placement="start"
            variant="outlined"
            className={contentClassName}
            content={bodyContent}
            contentRender={renderAssistantMarkdown}
            footer={footer}
            styles={{ content: { color: theme.node.text } }}
        >
            {children}
        </Bubble>
    );
});

/**
 * Markdown 链接的安全处理：外链点击前先弹确认框（承接原 Streamdown 的 linkSafety 能力）。
 */
function SafeMarkdownLink(props: { href?: string; children?: ReactNode }) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const copyText = useCopyText();
    const [open, setOpen] = useState(false);
    const url = props.href || "";
    const isExternal = /^https?:\/\//i.test(url);
    if (!isExternal) {
        return <a href={url}>{props.children}</a>;
    }
    return (
        <>
            <a
                href={url}
                onClick={(event) => {
                    event.preventDefault();
                    setOpen(true);
                }}
            >
                {props.children}
            </a>
            <Modal
                open={open}
                title={t("agent.link.externalWarning", { defaultValue: "即将打开外部链接" })}
                onCancel={() => setOpen(false)}
                footer={[
                    <Button
                        key="copy"
                        onClick={() => {
                            void copyText(url);
                            message.success(t("copied", { defaultValue: "已复制" }));
                        }}
                    >
                        {t("copyLink", { defaultValue: "复制链接" })}
                    </Button>,
                    <Button key="open" type="primary" onClick={() => { window.open(url, "_blank", "noopener,noreferrer"); setOpen(false); }}>
                        {t("openExternal", { defaultValue: "继续打开" })}
                    </Button>,
                ]}
            >
                <div className="break-all text-sm opacity-70">{url}</div>
            </Modal>
        </>
    );
}

/** 思考过程区块（X Think）：streaming 为真时显示「思考中」，结束后切换为「已完成思考」 */
export const AgentXThinking = memo(function AgentXThinking({
    text,
    streaming,
    labels,
}: {
    text: string;
    streaming?: boolean;
    labels?: { title?: string; done?: string; streaming?: string };
}) {
    const title = streaming ? labels?.streaming || "深度思考" : labels?.done || "已完成思考";
    return (
        <Think title={title} loading={Boolean(streaming)} defaultExpanded={false}>
            {text}
        </Think>
    );
});

/** 秒 → 「12s」/「1m05s」。 */
const formatElapsed = (seconds: number): string => {
    if (seconds < 60) return `${seconds}s`;
    return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
};

/**
 * 思考轮次计时（itemId → 开始/结束毫秒）。模块级持有，原因是消息的 React key（id）会在
 * 回合收尾被服务端快照重写（scopeChatItem 的 pending 作用域 → 真实 turnId），组件重挂载、
 * 存在组件 state 里的计时会整段丢失——「已完成思考 · Ns」显示不出来的根因。
 * itemId 不被 scopeChatItem 改写，是全链路稳定的定位键（增量回调/收尾查找都用它）。
 */
const reasoningRuns = new Map<string, { startedAt: number; endedAt?: number }>();
const REASONING_RUNS_CAP = 100;

function recordReasoningStart(runKey: string) {
    if (reasoningRuns.has(runKey)) return;
    // 防膨胀：超过上限按插入序淘汰最早的记录（一轮思考一条，正常会话远够）。
    if (reasoningRuns.size >= REASONING_RUNS_CAP) {
        const excess = reasoningRuns.size - REASONING_RUNS_CAP + 1;
        let dropped = 0;
        for (const key of reasoningRuns.keys()) {
            if (dropped++ >= excess) break;
            reasoningRuns.delete(key);
        }
    }
    reasoningRuns.set(runKey, { startedAt: Date.now() });
}

/**
 * 思考中状态图标：四角星自转（四重对称，转 90° 回到同形，循环无缝）+ 右上角小星闪烁。
 * 对标 rare-ui AiStatus 的 thinking 图标（motion 数组关键帧 → 等价 CSS 关键帧），
 * 替换 antd Think 默认的通用转圈；经 Think 的 loading 属性传入（loading=节点即替换图标）。
 */
function AgentThinkingSparkIcon() {
    return (
        <span className="agent-think-spark" aria-hidden="true">
            <svg viewBox="0 0 24 24" className="agent-think-spark-main">
                <path d="M12 3Q13.5 10.5 21 12Q13.5 13.5 12 21Q10.5 13.5 3 12Q10.5 10.5 12 3Z" fill="currentColor" />
            </svg>
            <svg viewBox="4 4 16 16" className="agent-think-spark-twinkle">
                <path d="M12 7Q12.5 11.5 17 12Q12.5 12.5 12 17Q11.5 12.5 7 12Q11.5 11.5 12 7Z" fill="currentColor" />
            </svg>
        </span>
    );
}

/**
 * 流式思考过程区块：思考中自动展开并**只露出两行**（让用户看到「在动」），
 * 思考结束后自动整体折叠回一行标题。
 *
 * 为什么不用 defaultExpanded：defaultExpanded 只在挂载时生效，流结束不会自动收起；
 * 这里用受控 expanded + onExpand 实现「思考中展开 → 结束收起」，同时保留用户手动点开的能力。
 *
 * 滚动方式（底部跟随）：容器固定两行高，思考文本持续增长时把 scrollTop 顶到底，
 * 因此**始终露出最新的两行**（旧行被向上顶出视野），而不是固定在开头两行。
 * 配合末尾的行内光标，观感等价于「模型正在此处逐字书写」。
 *
 * 空内容处理：纯生成态（如生图）或首 token 尚未到达时正文为空，此时不展开（避免一块空白），
 * 但标题会带上「已等待 Ns」计时，保证用户始终能看到"任务还在跑"，不会误判为没响应。
 *
 * 标题行（对标 rare-ui AiStatus，2026-11-22）：进行中 → 标签文字流光 + 计时；结束 → 标签恢复静态、
 * 耗时保留（「· 12s」）。挂载即结束的历史消息没有本轮可报（hasRun=false），不显示耗时。
 */
export const AgentXThinkingStream = memo(function AgentXThinkingStream({
    text,
    content,
    active,
    preferCollapsed,
    title,
    runKey,
}: {
    text?: string;
    /** 自定义内容节点（如 Streamdown 渲染的 Markdown）；给了 content 就用它，否则用 text。 */
    content?: ReactNode;
    active?: boolean;
    /** 生图占位/已出图整理说明等阶段优先折叠思考文本，仅保留一行状态标题，避免挡住下方图片。 */
    preferCollapsed?: boolean;
    title?: ReactNode;
    /** 本轮思考的稳定标识（itemId）：计时记录挂在模块级 reasoningRuns 上，组件因 id 重写
     *  重挂载后仍能读回「本轮跑了多久」。不给则退化为旧口径（结束不显示耗时）。 */
    runKey?: string;
}) {
    // 记录用户是否手动干预过展开状态；阶段切入折叠态（开始生图/思考结束）时会自动归零，确保不残留展开墙。
    const [userOverride, setUserOverride] = useState<boolean | null>(null);
    // 计时基准在 reasoningRuns（模块级，runKey 键）；这里只留一个节拍器驱动「进行中」的秒数刷新。
    const [, setTick] = useState(0);
    const wasActiveRef = useRef(active);
    const wasPreferCollapsedRef = useRef(Boolean(preferCollapsed));
    // 底部跟随：文本每次增长后把滚动位置顶到底，露出最新几行。
    const scrollRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
        if (!active) {
            return;
        }
        if (runKey) recordReasoningStart(runKey);
        const timer = window.setInterval(() => setTick((value) => value + 1), 1000);
        return () => window.clearInterval(timer);
    }, [active, runKey]);

    // active true→false 的瞬间记录结束时刻（elapsed 在此冻结）并自动收起思考区；
    // 进入 preferCollapsed（生图/整理说明）时同样自动收起，事后用户仍可随时手动点开。
    useEffect(() => {
        if (wasActiveRef.current && !active) {
            if (runKey) {
                const run = reasoningRuns.get(runKey);
                if (run && !run.endedAt) run.endedAt = Date.now();
            }
            setUserOverride(null);
        }
        wasActiveRef.current = active;
    }, [active, runKey]);

    useEffect(() => {
        const nextCollapsed = Boolean(preferCollapsed);
        if (!wasPreferCollapsedRef.current && nextCollapsed) {
            setUserOverride(null);
        }
        wasPreferCollapsedRef.current = nextCollapsed;
    }, [preferCollapsed]);

    // useLayoutEffect：在浏览器绘制前完成滚动，避免出现「先闪一下旧位置再跳到底」。
    useLayoutEffect(() => {
        const el = scrollRef.current;
        if (!el || !active) return;
        el.scrollTop = el.scrollHeight;
    }, [active, text, content]);

    const run = runKey ? reasoningRuns.get(runKey) : undefined;
    const elapsedSec = run ? Math.max(0, Math.floor(((run.endedAt ?? Date.now()) - run.startedAt) / 1000)) : 0;
    const hasContent = Boolean((text && text.trim()) || content);
    const expanded = userOverride ?? (Boolean(active) && !preferCollapsed && hasContent);
    const handleExpand = useCallback((next: boolean) => {
        setUserOverride(next);
    }, []);
    const renderedTitle = (
        <span className="inline-flex items-baseline gap-1.5">
            {active ? <span className="agent-think-shimmer">{title}</span> : title}
            {active ? (
                elapsedSec > 0 ? <span className="tabular-nums opacity-55">{formatElapsed(elapsedSec)}</span> : null
            ) : run?.endedAt && elapsedSec > 0 ? (
                <span className="tabular-nums opacity-55">· {formatElapsed(elapsedSec)}</span>
            ) : null}
        </span>
    );
    // 思考中：4～5 行流式视窗 + 底部跟随；结束后用户手动点开则用舒适限高滚动，避免几千字冲爆侧栏。
    const isLiveClamp = Boolean(active) && !preferCollapsed && hasContent;
    const contentClass = isLiveClamp ? "agent-think-clamp" : undefined;
    const innerClass = isLiveClamp ? "agent-think-scroller" : hasContent ? "agent-think-expanded thin-scrollbar" : undefined;
    return (
        <Think
            title={renderedTitle}
            loading={active ? <AgentThinkingSparkIcon /> : false}
            expanded={expanded}
            onExpand={handleExpand}
            className="agent-think-stream mb-1.5"
            classNames={{ content: contentClass }}
        >
            <div ref={scrollRef} className={innerClass}>
                {content ?? text}
                {isLiveClamp ? <span className="agent-think-caret" aria-hidden="true" /> : null}
            </div>
        </Think>
    );
});
