import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { Popover } from "antd";
import { ImagePlus, Sparkles, WandSparkles } from "lucide-react";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import { thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import { isElementRendered } from "@/lib/canvas/canvas-clipboard";
import { buildCanvasResourceReferences, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { listAllSkills, type SkillRecord } from "@/lib/agent/agent-memory";
import { isImeComposing, isPlainEnterKey } from "@/lib/keyboard-event";
import type { AgentSkillSummary } from "@/services/api/canvas-agent";
import { useAgentSkillStore } from "@/stores/use-agent-skill-store";
import { useAgentStore, type AgentCanvasReference, type AgentSkillReference } from "@/stores/use-agent-store";
import { AgentCanvasReferencePreview, canvasReferenceIcon, canvasReferenceKindLabel } from "./agent-canvas-reference-preview";
import { agentInlineTokenClass, agentInlineTokenMediaClass, agentReferenceMarker, agentSkillMarker, parseAgentInlineTokens } from "./agent-chat-inline-tokens";

type CommandAnchorRect = { left: number; top: number; bottom: number; right: number };
type ComposerCommand = { type: "skill" | "resource"; query: string; length: number; anchorRect: CommandAnchorRect | null };
type ComposerCandidate = { type: "skill"; skill: AgentSkillSummary } | { type: "skillpack"; pack: SkillRecord } | { type: "resource"; reference: CanvasResourceReference };
type ReferenceHover = { reference: AgentCanvasReference; left: number; top: number; width: number; height: number };

export function AgentChatPromptInput({ value, disabled, placeholder, theme, onChange, onSubmit, onAddFiles, onAddDocFiles, mentionReferences, allowSkills = true, menuPlacement = "top", emptyMentionAction, onSelectSkillPack, editorClassName, placeholderClassName }: {
    value: string;
    disabled?: boolean;
    placeholder: string;
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    onChange: (value: string) => void;
    onSubmit: () => void;
    onAddFiles?: (files: FileList | File[] | null) => void | Promise<void>;
    onAddDocFiles?: (files: FileList | File[] | null) => void | Promise<void>;
    /**
     * @ 候选改由调用方给（首页三模式 = 输入框自己上传的素材）。给了就**只用这份**：
     * 不读画布快照、不写 `canvasReferences`（那条链路按 nodeId 回画布取字节，首页没有画布）。
     */
    mentionReferences?: CanvasResourceReference[];
    allowSkills?: boolean;
    menuPlacement?: "top" | "bottom";
    emptyMentionAction?: { label: string; onSelect: () => void };
    /** web 技能包由外层以独立胶囊条展示时注入：选中 `/` 候选后剥离输入命令并交由上层挂载，避免插入行内硬盒。 */
    onSelectSkillPack?: (pack: SkillRecord, nextBody: string) => void;
    editorClassName?: string;
    placeholderClassName?: string;
}) {
    const containerRef = useRef<HTMLDivElement>(null);
    const editorRef = useRef<HTMLDivElement>(null);
    const composingRef = useRef(false);
    const lastEmittedRef = useRef(value);
    const skills = useAgentSkillStore((state) => state.skills);
    const skillsLoading = useAgentSkillStore((state) => state.loading);
    const selectedSkill = useAgentSkillStore((state) => state.selectedSkill);
    const canvasReferences = useAgentStore((state) => state.canvasReferences);
    const [command, setCommand] = useState<ComposerCommand | null>(null);
    const [activeIndex, setActiveIndex] = useState(0);
    const [resourceCandidates, setResourceCandidates] = useState<CanvasResourceReference[]>([]);
    const [packSkills, setPackSkills] = useState<SkillRecord[]>([]);
    const [referenceHover, setReferenceHover] = useState<ReferenceHover | null>(null);
    // 拖拽图片入对话框的悬停反馈：dragenter/dragleave 成对计数（子元素间移动会反复触发），归零才算离开。
    const dragDepthRef = useRef(0);
    const [dragActive, setDragActive] = useState(false);

    const messageSkill = useMemo<AgentSkillReference | undefined>(() => selectedSkill ? {
        name: selectedSkill.name,
        path: selectedSkill.path,
        displayName: selectedSkill.interface?.displayName || undefined,
    } : undefined, [selectedSkill]);
    // @ 作用域：给了 mentionReferences 就只看这一份（首页三模式 = 输入框自己上传的素材），
    // 否则维持原样跟画布引用走（画布页 Agent 面板 / 节点面板）。
    const uploadScoped = Boolean(mentionReferences);
    const packSkillRefs = useMemo<AgentSkillReference[]>(
        () => packSkills.map((pack) => ({ name: pack.name, path: `skillpack:${pack.name}`, coverUrl: pack.coverUrl })),
        [packSkills],
    );
    const activeReferences = mentionReferences ?? canvasReferences;
    const tokens = useMemo(
        () => parseAgentInlineTokens(value, activeReferences, messageSkill, packSkillRefs),
        [activeReferences, messageSkill, packSkillRefs, value],
    );

    useEffect(() => {
        if (!allowSkills) return;
        const load = () => void listAllSkills().then(setPackSkills).catch(() => setPackSkills([]));
        load();
        window.addEventListener("agent:skills-changed", load);
        return () => window.removeEventListener("agent:skills-changed", load);
    }, [allowSkills]);
    // 上传作用域没有「已选集合」这份独立状态：文本里有标记就算选中（tokens 本就由文本解析得来）。
    const selectedReferenceIds = useMemo(() => new Set(uploadScoped
        ? tokens.flatMap((token) => (token.type === "reference" ? [token.reference.nodeId] : []))
        : canvasReferences.map((item) => item.nodeId)), [canvasReferences, tokens, uploadScoped]);
    const engine = useAgentStore((state) => state.engine);
    const candidates = useMemo<ComposerCandidate[]>(() => {
        if (!command) return [];
        const query = command.query.trim().toLowerCase();
        if (command.type === "skill") {
            // 按当前引擎隔离技能候选：web 引擎仅展示技能包，桥接引擎仅展示本机 Skill，避免误选静默失效。
            if (engine === "web") {
                return packSkills
                    .filter((pack) => !query || pack.name.toLowerCase().includes(query) || pack.content.toLowerCase().includes(query))
                    .map((pack) => ({ type: "skillpack" as const, pack }));
            }
            return skills
                .filter((skill) => skill.enabled && (!query || [skill.name, skill.description, skill.interface?.displayName, skill.interface?.shortDescription, skill.shortDescription].some((item) => item?.toLowerCase().includes(query))))
                .map((skill) => ({ type: "skill" as const, skill }));
        }
        return resourceCandidates
            .filter((reference) => !selectedReferenceIds.has(reference.nodeId) && (!query || `${reference.label} ${reference.title} ${reference.kind} ${reference.text || ""}`.toLowerCase().includes(query)))
            .map((reference) => ({ type: "resource", reference }));
    }, [command, engine, packSkills, resourceCandidates, selectedReferenceIds, skills]);

    useEffect(() => {
        const editor = editorRef.current;
        if (!editor || document.activeElement === editor && value === lastEmittedRef.current) return;
        editor.replaceChildren(...tokens.map((token) => {
            if (token.type === "text") return document.createTextNode(token.value);
            return token.type === "skill"
                ? createSkillToken(token.skill, theme)
                : createReferenceToken(token.reference, theme);
        }));
        lastEmittedRef.current = value;
    }, [theme, tokens, value]);

    // 底栏「技能」按钮的插入通道：若外层通过 onSelectSkillPack 接管技能胶囊，则由外层统一响应事件，避免重复插入。
    useEffect(() => {
        if (onSelectSkillPack) return;
        const handler = (event: Event) => {
            const detail = (event as CustomEvent<{ name: string; coverUrl?: string }>).detail;
            const name = detail?.name;
            const editor = editorRef.current;
            if (!name || !editor) return;
            const coverUrl = detail?.coverUrl || packSkills.find((item) => item.name === name)?.coverUrl;
            editor.focus();
            insertTokenAtCaret(editor, createSkillToken({ name, path: `skillpack:${name}`, coverUrl }, theme));
            emit(serializeEditor(editor));
        };
        window.addEventListener("agent:insert-skill", handler);
        return () => window.removeEventListener("agent:insert-skill", handler);
    }, [onSelectSkillPack, packSkills, theme]);

    const pendingInsertReferences = useAgentStore((state) => state.pendingInsertReferences);

    // 外部引用插入通道（消息「引用到画布」/ 画布节点右键「引用画布素材」）：
    // 同步追加 canvasReferences 并在编辑器内插入不可编辑 @label 胶囊，防止打字时被 syncSelectedMetadata 静默清空。
    const applyExternalReferences = (references: CanvasResourceReference[] | undefined) => {
        const editor = editorRef.current;
        if (!references?.length || !editor) return false;
        const current = useAgentStore.getState().canvasReferences;
        const existingIds = new Set(current.map((item) => item.nodeId));
        const nextRefs = [...current];
        const toInsert: CanvasResourceReference[] = [];
        for (const ref of references) {
            if (!existingIds.has(ref.nodeId)) {
                existingIds.add(ref.nodeId);
                nextRefs.push(ref);
            }
            const alreadyInDom = Boolean(editor.querySelector(`[data-agent-token-kind='resource'][data-node-id="${CSS.escape(ref.nodeId)}"]`));
            if (!alreadyInDom) toInsert.push(ref);
        }
        useAgentStore.getState().setAgentState({ canvasReferences: nextRefs });
        editor.focus();
        for (const ref of toInsert) {
            insertTokenAtCaret(editor, createReferenceToken(ref, theme));
        }
        emit(serializeEditor(editor));
        return true;
    };

    useEffect(() => {
        if (uploadScoped) return;
        const handler = (event: Event) => {
            const references = (event as CustomEvent<{ references?: CanvasResourceReference[] }>).detail?.references;
            applyExternalReferences(references);
        };
        window.addEventListener("agent:insert-references", handler);
        return () => window.removeEventListener("agent:insert-references", handler);
    }, [theme, uploadScoped]);

    // 消费 store 中排队的画布引用（彻底消除首次懒加载面板时 setTimeout(80) 的竞态丢引用）。
    useEffect(() => {
        if (uploadScoped || !pendingInsertReferences.length) return;
        if (applyExternalReferences(pendingInsertReferences)) {
            useAgentStore.getState().setAgentState({ pendingInsertReferences: [] });
        }
    }, [pendingInsertReferences, theme, uploadScoped]);

    const emit = (next: string) => {
        lastEmittedRef.current = next;
        onChange(next);
    };

    const closeCommand = () => {
        setCommand(null);
        setActiveIndex(0);
    };

    const syncCommand = () => {
        const text = textBeforeCaret(editorRef.current);
        // 放宽 @ 触发：允许中文或标点后直接输入 @（如「把@图1改亮」），仅排除邮箱前缀（字母/数字/点后紧跟 @）；
        // `/` 技能命令仍要求行首或空白后触发，避免路径/URL 误弹。
        const slashMatch = allowSkills ? /(^|\s)(\/)([^\s/@]*)$/.exec(text) : null;
        const mentionMatch = !slashMatch ? /(?<![a-zA-Z0-9._%+-])(@)([^\s/@]*)$/.exec(text) : null;
        const match = slashMatch || mentionMatch;
        if (!match) return closeCommand();
        const type = slashMatch ? "skill" : "resource";
        const query = (slashMatch ? slashMatch[3] : mentionMatch?.[2]) || "";
        const length = query.length + 1;
        const anchorRect = getCommandTriggerRect(editorRef.current, length);
        setCommand({ type, query, length, anchorRect });
        setActiveIndex(0);
        if (type === "skill") {
            const agent = useAgentStore.getState();
            const skillState = useAgentSkillStore.getState();
            if (agent.connected && !skillState.loaded && !skillState.loading) void skillState.loadSkills(agent.url.trim().replace(/\/$/, ""), agent.token);
            // 全量技能包（内置 + 用户自建）同步进候选，无论桥接是否连接
            void listAllSkills().then((items) => setPackSkills(items)).catch(() => setPackSkills([]));
            return;
        }
        // 首页三模式：候选就是输入框自己上传的素材。不读画布快照——首页没有画布，那一刻的 nodes
        // 属于上一次打开的某张画布，列出来点进去只会得到「素材已不存在」。
        if (mentionReferences) return setResourceCandidates(mentionReferences);
        const snapshot = useAgentStore.getState().canvasContext?.snapshot;
        const references = buildCanvasResourceReferences(snapshot?.nodes || []);
        const selectedIds = new Set(snapshot?.selectedNodeIds || []);
        setResourceCandidates([...references.filter((item) => selectedIds.has(item.nodeId)), ...references.filter((item) => !selectedIds.has(item.nodeId))]);
    };

    const syncFromEditor = () => {
        const editor = editorRef.current;
        if (!editor) return;
        const next = serializeEditor(editor);
        emit(next);
        syncSelectedMetadata(editor, uploadScoped);
        syncCommand();
    };

    const insertCandidate = (candidate: ComposerCandidate) => {
        const editor = editorRef.current;
        if (!editor || !command) return;
        if (candidate.type === "skill") editor.querySelector<HTMLElement>("[data-agent-token-kind='skill']")?.remove();
        removeTextBeforeCaret(command.length);

        if (candidate.type === "skillpack") {
            if (onSelectSkillPack) {
                const nextBody = serializeEditor(editor);
                lastEmittedRef.current = nextBody;
                onSelectSkillPack(candidate.pack, nextBody);
                closeCommand();
                return;
            }
            // 回退路径：无独立技能胶囊时插入行内技能标签（序列化文本为 $名称）
            const skillRef: AgentSkillReference = {
                name: candidate.pack.name,
                path: `skillpack:${candidate.pack.name}`,
                coverUrl: candidate.pack.coverUrl,
            };
            insertTokenAtCaret(editor, createSkillToken(skillRef, theme));
            emit(serializeEditor(editor));
            closeCommand();
            return;
        }
        if (candidate.type === "skill") {
            const base = serializeEditor(editor);
            const defaultPrompt = candidate.skill.interface?.defaultPrompt?.trim();
            if (!base.trim() && defaultPrompt) {
                emit("");
                useAgentSkillStore.getState().selectSkill(candidate.skill);
                closeCommand();
                return;
            }
            insertTokenAtCaret(editor, createSkillToken({ name: candidate.skill.name, path: candidate.skill.path, displayName: candidate.skill.interface?.displayName || undefined }, theme));
            const next = serializeEditor(editor);
            emit(next);
            useAgentSkillStore.getState().selectSkill(candidate.skill);
        } else {
            // 上传作用域：素材本来就在输入框里（参考图 / 附件），插标记就够，不写 canvasReferences——
            // 那条 store 记录的是「画布节点引用」，发送时按 nodeId 回画布取字节，首页没有画布。
            if (!uploadScoped) {
                const current = useAgentStore.getState().canvasReferences;
                if (!current.some((item) => item.nodeId === candidate.reference.nodeId)) useAgentStore.getState().setAgentState({ canvasReferences: [...current, candidate.reference] });
            }
            insertTokenAtCaret(editor, createReferenceToken(candidate.reference, theme));
            emit(serializeEditor(editor));
        }
        closeCommand();
    };

    const runEmptyAction = () => {
        const editor = editorRef.current;
        if (!editor || !command || !emptyMentionAction) return;
        removeTextBeforeCaret(command.length);
        emit(serializeEditor(editor));
        closeCommand();
        emptyMentionAction.onSelect();
    };

    const handleCommandKey = (event: KeyboardEvent<HTMLDivElement>) => {
        if (!command || isImeComposing(event)) return false;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (candidates.length) setActiveIndex((index) => (index + (event.key === "ArrowDown" ? 1 : candidates.length - 1)) % candidates.length);
            return true;
        }
        if (event.key === "Enter" || event.key === "Tab") {
            event.preventDefault();
            if (candidates.length) insertCandidate(candidates[Math.min(activeIndex, candidates.length - 1)]);
            else if (command.type === "resource" && activeReferences.length === 0 && emptyMentionAction) runEmptyAction();
            return true;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            closeCommand();
            return true;
        }
        return false;
    };

    const showReferencePreview = (event: MouseEvent<HTMLDivElement>) => {
        const token = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-agent-token-kind='resource']") : null;
        const container = containerRef.current;
        if (!token || !container?.contains(token)) return setReferenceHover(null);
        const reference = activeReferences.find((item) => item.nodeId === token.dataset.nodeId);
        if (!reference) return setReferenceHover(null);
        const tokenRect = token.getBoundingClientRect();
        const containerRect = container.getBoundingClientRect();
        setReferenceHover({ reference, left: tokenRect.left - containerRect.left, top: tokenRect.top - containerRect.top, width: tokenRect.width, height: tokenRect.height });
    };

    return (
        <div ref={containerRef} className={"relative rounded-lg transition-shadow" + (dragActive ? " ring-2 ring-ring/40" : "")}>
            {!value.trim() ? <div className={`rasgo-prompt-placeholder pointer-events-none absolute text-sm leading-6 ${placeholderClassName || "left-1 top-1"}`} style={{ color: theme.node.placeholder }}>{placeholder}</div> : null}
            <div
                ref={editorRef}
                contentEditable={!disabled}
                suppressContentEditableWarning
                role="textbox"
                aria-multiline="true"
                aria-label={placeholder}
                className={editorClassName || "rasgo-prompt-editor thin-scrollbar max-h-32 min-h-20 w-full overflow-y-auto whitespace-pre-wrap break-words bg-transparent px-1 py-1 text-sm leading-6 outline-none"}
                style={{ color: theme.node.text, cursor: disabled ? "default" : "text" }}
                onInput={() => {
                    if (!composingRef.current) syncFromEditor();
                }}
                onCompositionStart={() => { composingRef.current = true; }}
                onCompositionEnd={() => {
                    composingRef.current = false;
                    syncFromEditor();
                }}
                onPaste={(event) => {
                    // 只在当前有焦点时才处理粘贴 —— 避免拦截全局粘贴（如 Ctrl+V 贴图片到画布）。
                    if (document.activeElement !== editorRef.current) return;
                    // 面板收起后编辑器仍留在 DOM 且焦点可能卡在里面：这时用户是对着画布粘贴，
                    // 不能把图/文字吞进看不见的聊天框。拦下默认行为（否则内容仍会插进隐藏编辑器）。
                    if (!isElementRendered(editorRef.current)) {
                        event.preventDefault();
                        return;
                    }
                    const isImg = (file: File) => file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|svg|avif|heic|heif)$/i.test(file.name);
                    const allFiles = Array.from(event.clipboardData.files);
                    const images = allFiles.filter(isImg);
                    const docs = allFiles.filter((file) => !isImg(file));
                    if ((images.length && onAddFiles) || (docs.length && onAddDocFiles)) {
                        event.preventDefault();
                        if (images.length && onAddFiles) void onAddFiles(images);
                        if (docs.length && onAddDocFiles) void onAddDocFiles(docs);
                        return;
                    }
                    event.preventDefault();
                    insertTextAtCaret(event.clipboardData.getData("text/plain"));
                    syncFromEditor();
                }}
                onDragEnter={(event) => {
                    // 拖拽图片/文档入对话框：onAddFiles/onAddDocFiles 缺省时不接管（画布全局 drop 不受影响）。
                    if (!onAddFiles && !onAddDocFiles) return;
                    event.preventDefault();
                    dragDepthRef.current += 1;
                    setDragActive(true);
                }}
                onDragOver={(event) => {
                    if (!onAddFiles && !onAddDocFiles) return;
                    event.preventDefault(); // 允许 drop
                }}
                onDragLeave={(event) => {
                    if (!onAddFiles && !onAddDocFiles) return;
                    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
                    if (!dragDepthRef.current) setDragActive(false);
                }}
                onDrop={(event) => {
                    if (!onAddFiles && !onAddDocFiles) return;
                    event.preventDefault();
                    dragDepthRef.current = 0;
                    setDragActive(false);
                    // 面板收起/隐藏的编辑器不吞拖拽（与 paste 的 isElementRendered 门控同源）。
                    if (!isElementRendered(editorRef.current)) return;
                    const isImg = (file: File) => file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|svg|avif|heic|heif)$/i.test(file.name);
                    const allFiles = Array.from(event.dataTransfer.files);
                    const images = allFiles.filter(isImg);
                    const docs = allFiles.filter((file) => !isImg(file));
                    if ((images.length && onAddFiles) || (docs.length && onAddDocFiles)) {
                        if (images.length && onAddFiles) void onAddFiles(images);
                        if (docs.length && onAddDocFiles) void onAddDocFiles(docs);
                        return;
                    }
                    const text = event.dataTransfer.getData("text/plain");
                    if (text) {
                        insertTextAtCaret(text);
                        syncFromEditor();
                    }
                }}
                onKeyDown={(event) => {
                    event.stopPropagation();
                    if (isImeComposing(event) || handleCommandKey(event)) return;
                    if ((event.key === "Backspace" || event.key === "Delete") && deleteAdjacentToken(event.key)) {
                        event.preventDefault();
                        requestAnimationFrame(syncFromEditor);
                        return;
                    }
                    if (isPlainEnterKey(event)) {
                        event.preventDefault();
                        onSubmit();
                        return;
                    }
                    requestAnimationFrame(syncCommand);
                }}
                onKeyUp={(event) => {
                    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) syncCommand();
                }}
                onClick={syncCommand}
                onMouseOver={showReferencePreview}
                onMouseLeave={() => setReferenceHover(null)}
                onBlur={(event) => {
                    if (event.relatedTarget instanceof HTMLElement && event.relatedTarget.closest("[data-agent-command-menu]")) return;
                    window.setTimeout(closeCommand, 120);
                }}
            />
            {referenceHover ? (
                <Popover
                    open
                    placement="top"
                    content={<AgentCanvasReferencePreview reference={referenceHover.reference} previewUrl={referenceHover.reference.previewUrl} previewText={referenceHover.reference.text} theme={theme} />}
                >
                    <span
                        aria-hidden
                        className="pointer-events-none absolute"
                        style={{ left: referenceHover.left, top: referenceHover.top, width: referenceHover.width, height: referenceHover.height }}
                    />
                </Popover>
            ) : null}
            {command ? (
                <AgentCommandMenu
                    command={command}
                    candidates={candidates}
                    activeIndex={Math.min(activeIndex, Math.max(candidates.length - 1, 0))}
                    loading={command.type === "skill" && skillsLoading}
                    theme={theme}
                    uploadScoped={uploadScoped}
                    placement={menuPlacement}
                    anchorElement={containerRef.current}
                    triggerRect={command.anchorRect}
                    emptyAction={!candidates.length && command.type === "resource" && activeReferences.length === 0 && emptyMentionAction ? { label: emptyMentionAction.label, onSelect: runEmptyAction } : undefined}
                    onSelect={insertCandidate}
                />
            ) : null}
        </div>
    );
}
function AgentCommandMenu({ command, candidates, activeIndex, loading, theme, uploadScoped, placement, anchorElement, triggerRect, emptyAction, onSelect }: { command: ComposerCommand; candidates: ComposerCandidate[]; activeIndex: number; loading: boolean; theme: (typeof canvasThemes)[keyof typeof canvasThemes]; uploadScoped: boolean; placement: "top" | "bottom"; anchorElement: HTMLElement | null; triggerRect: CommandAnchorRect | null; emptyAction?: { label: string; onSelect: () => void }; onSelect: (candidate: ComposerCandidate) => void }) {
    const { t } = useTranslation();
    const activeItemRef = useRef<HTMLButtonElement | null>(null);
    useEffect(() => { activeItemRef.current?.scrollIntoView({ block: "nearest" }); }, [activeIndex]);
    const stopPropagation = (event: PointerEvent | MouseEvent) => event.stopPropagation();
    const containerRect = anchorElement?.getBoundingClientRect() ?? null;
    const rawRect = triggerRect ?? containerRect;
    const autoFlipBottom = placement === "top" && rawRect != null && rawRect.top < 280 && window.innerHeight - rawRect.bottom > rawRect.top;
    const openBelow = placement === "bottom" || autoFlipBottom;
    const menuWidth = Math.min(340, Math.max(240, window.innerWidth - 16));
    const isDark = theme.node.text === "#eceef2";
    const activeRowBg = isDark ? "rgba(255, 255, 255, 0.085)" : "rgba(0, 0, 0, 0.055)";
    const dividerColor = isDark ? "rgba(255, 255, 255, 0.075)" : "rgba(0, 0, 0, 0.075)";
    const iconTileBg = isDark ? "rgba(255, 255, 255, 0.06)" : "rgba(0, 0, 0, 0.045)";

    // 紧贴 `/` 或 `@` 触发字符定位（+6px），左右限制在视口内；无有效光标矩形时回退到编辑器容器
    const usePortal = Boolean(rawRect);
    const maxLeft = Math.max(8, window.innerWidth - menuWidth - 8);
    const preferredLeft = rawRect ? rawRect.left : 8;
    const clampedLeft = Math.min(Math.max(preferredLeft, 8), maxLeft);
    const menuStyle: CSSProperties = rawRect
        ? openBelow
            ? {
                  left: clampedLeft,
                  top: Math.min(rawRect.bottom + 6, Math.max(8, window.innerHeight - 240)),
                  width: menuWidth,
              }
            : {
                  left: clampedLeft,
                  bottom: Math.min(Math.max(8, window.innerHeight - rawRect.top + 6), Math.max(8, window.innerHeight - 240)),
                  width: menuWidth,
              }
        : {};

    const menuNode = (
        <div
            data-agent-command-menu
            className={
                usePortal
                    ? "fixed z-[1200] overflow-hidden rounded-[10px] bg-popover text-popover-foreground shadow-[0_14px_32px_-4px_rgba(0,0,0,0.12)] ring-1 ring-foreground/10 dark:shadow-[0_14px_36px_-4px_rgba(0,0,0,0.56)]"
                    : "absolute bottom-[calc(100%+8px)] left-0 z-[120] w-full min-w-68 overflow-hidden rounded-[10px] bg-popover text-popover-foreground shadow-[0_14px_32px_-4px_rgba(0,0,0,0.12)] ring-1 ring-foreground/10 dark:shadow-[0_14px_36px_-4px_rgba(0,0,0,0.56)]"
            }
            style={menuStyle}
            onPointerDown={stopPropagation}
            onMouseDown={stopPropagation}
        >
            <div className="border-b px-3 py-2 text-[11.5px] font-medium" style={{ borderColor: dividerColor, color: theme.node.muted }}>
                {t(command.type === "skill" ? "agent.composer.mentions.selectSkill" : uploadScoped ? "agent.composer.mentions.selectUploadResource" : "agent.composer.mentions.selectResource")}{command.query ? ` · ${command.query}` : ""}
            </div>
            <div className="thin-scrollbar max-h-[min(18rem,40vh)] space-y-0.5 overflow-y-auto p-1.5">
                {candidates.length ? candidates.map((candidate, index) => {
                    const skill = candidate.type === "skill" ? candidate.skill : null;
                    const pack = candidate.type === "skillpack" ? candidate.pack : null;
                    const reference = candidate.type === "resource" ? candidate.reference : null;
                    const title = skill ? skill.interface?.displayName || skill.name : pack ? pack.name : reference?.title || "";
                    const description = skill ? skill.interface?.shortDescription || skill.shortDescription || skill.description : pack ? pack.description || `${pack.content.length} 字` : reference ? `${agentReferenceMarker(reference)} · ${canvasReferenceKindLabel(reference.kind)}` : "";
                    const key = skill ? `${skill.name}:${skill.path}` : pack ? `pack:${pack.name}` : reference?.nodeId || String(index);
                    const isActive = index === activeIndex;
                    return (
                        <button key={key} ref={isActive ? activeItemRef : undefined} type="button" className="flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-[7px] px-2 py-1.5 text-left transition-colors hover:bg-black/[0.045] dark:hover:bg-white/[0.07]" style={{ background: isActive ? activeRowBg : undefined, color: theme.node.text, fontSize: 12.5, lineHeight: 1.25 }} onPointerDown={(event) => { event.preventDefault(); onSelect(candidate); }}>
                            {skill ? (
                                <span className="grid size-7 shrink-0 place-items-center rounded-[6px]" style={{ backgroundColor: iconTileBg, color: theme.node.muted }}>
                                    <Sparkles className="size-3.5" />
                                </span>
                            ) : pack ? (
                                pack.coverUrl ? (
                                    <img src={pack.coverUrl} alt="" loading="lazy" decoding="async" className="size-7 shrink-0 rounded-[6px] object-cover" />
                                ) : (
                                    <span className="grid size-7 shrink-0 place-items-center rounded-[6px]" style={{ backgroundColor: iconTileBg, color: theme.node.muted }}>
                                        <WandSparkles className="size-3.5" />
                                    </span>
                                )
                            ) : reference ? <ReferencePreview reference={reference} /> : null}
                            <span className="min-w-0 flex-1">
                                <span className="block truncate font-medium" style={{ fontSize: 12.5, lineHeight: 1.3 }}>{title}</span>
                                <span className="mt-0.5 block truncate" style={{ color: theme.node.muted, fontSize: 11, lineHeight: 1.3 }}>{description}</span>
                            </span>
                        </button>
                    );
                }) : emptyAction ? (
                    <button type="button" className="flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-[7px] px-2 py-1.5 text-left transition-colors" style={{ background: activeRowBg, color: theme.node.text, fontSize: 12.5, lineHeight: 1.25 }} onPointerDown={(event) => { event.preventDefault(); emptyAction.onSelect(); }}>
                        <span className="grid size-7 shrink-0 place-items-center rounded-[6px]" style={{ backgroundColor: iconTileBg, color: theme.node.muted }}><ImagePlus className="size-3.5" /></span>
                        <span className="min-w-0 flex-1 truncate font-medium" style={{ fontSize: 12.5, lineHeight: 1.3 }}>{emptyAction.label}</span>
                    </button>
                ) : <div className="px-3 py-6 text-center text-xs" style={{ color: theme.node.muted }}>{t(loading ? "agent.composer.mentions.loadingSkills" : command.type === "skill" ? "agent.composer.mentions.noSkills" : uploadScoped ? "agent.composer.mentions.noUploadResources" : "agent.composer.mentions.noResources")}</div>}
            </div>
        </div>
    );
    return usePortal ? createPortal(menuNode, document.body) : menuNode;
}

/** 精确获取当前命令触发符号（`/` 或 `@`）的屏幕矩形，避免输入过滤词时弹层左右漂移。 */
function getCommandTriggerRect(editor: HTMLElement | null, commandLength: number): CommandAnchorRect | null {
    const selection = window.getSelection();
    if (!editor || !selection?.rangeCount) return null;
    const caretRange = selection.getRangeAt(0);
    if (!editor.contains(caretRange.startContainer)) return null;
    try {
        if (caretRange.startContainer.nodeType === Node.TEXT_NODE && caretRange.startOffset >= commandLength) {
            const triggerRange = document.createRange();
            const start = caretRange.startOffset - commandLength;
            triggerRange.setStart(caretRange.startContainer, start);
            triggerRange.setEnd(caretRange.startContainer, Math.min(start + 1, (caretRange.startContainer.textContent || "").length));
            const rect = triggerRange.getBoundingClientRect();
            if (rect.height > 0 || rect.width > 0) {
                return { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right };
            }
        }
        const rect = caretRange.getBoundingClientRect();
        if (rect.height > 0 || rect.width > 0) {
            return { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right };
        }
    } catch {
        /* ignore invalid range */
    }
    return null;
}

function ReferencePreview({ reference }: { reference: CanvasResourceReference }) {
    if (reference.kind === "image" && reference.previewUrl) return <img src={thumbnailUrl(reference.previewUrl)} alt="" decoding="async" className="size-9 rounded-md object-cover" />;
    const Icon = canvasReferenceIcon(reference.kind);
    return <span className="grid size-9 shrink-0 place-items-center"><Icon className="size-4" /></span>;
}

function createSkillToken(skill: AgentSkillReference, theme: (typeof canvasThemes)[keyof typeof canvasThemes]) {
    const token = createToken("skill", agentSkillMarker(skill), theme);
    token.dataset.skillName = skill.name;
    token.title = skill.path;
    if (skill.coverUrl) {
        const image = document.createElement("img");
        image.src = skill.coverUrl;
        image.alt = "";
        image.decoding = "async";
        image.className = agentInlineTokenMediaClass;
        token.append(image);
    }
    token.append(document.createTextNode(skill.displayName || skill.name));
    return token;
}

function createReferenceToken(reference: AgentCanvasReference, theme: (typeof canvasThemes)[keyof typeof canvasThemes]) {
    const token = createToken("resource", agentReferenceMarker(reference), theme);
    token.dataset.nodeId = reference.nodeId;
    token.title = reference.title;
    if (reference.kind === "image" && reference.previewUrl) {
        const image = document.createElement("img");
        image.src = thumbnailUrl(reference.previewUrl);
        image.alt = "";
        image.decoding = "async";
        image.className = agentInlineTokenMediaClass;
        token.append(image);
    }
    token.append(document.createTextNode(agentReferenceMarker(reference)));
    return token;
}

function createToken(kind: "skill" | "resource", marker: string, theme: (typeof canvasThemes)[keyof typeof canvasThemes]) {
    const token = document.createElement("span");
    token.contentEditable = "false";
    token.dataset.agentToken = marker;
    token.dataset.agentTokenKind = kind;
    token.className = agentInlineTokenClass;
    Object.assign(token.style, { background: theme.toolbar.panel, borderColor: theme.node.stroke, color: theme.node.text } as CSSProperties);
    return token;
}

function insertTokenAtCaret(editor: HTMLElement, token: HTMLElement) {
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const space = document.createTextNode(" ");
    if (!range || !editor.contains(range.startContainer)) {
        editor.append(token, space);
        placeCaretAfter(space);
        return;
    }
    range.deleteContents();
    range.insertNode(space);
    range.insertNode(token);
    placeCaretAfter(space);
}

function insertTextAtCaret(text: string) {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    range.deleteContents();
    const node = document.createTextNode(text);
    range.insertNode(node);
    placeCaretAfter(node);
}

function placeCaretAfter(node: Node) {
    const selection = window.getSelection();
    const range = document.createRange();
    range.setStartAfter(node);
    range.collapse(true);
    selection?.removeAllRanges();
    selection?.addRange(range);
}

function removeTextBeforeCaret(length: number) {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (range.startContainer.nodeType !== Node.TEXT_NODE || range.startOffset < length) return;
    range.setStart(range.startContainer, range.startOffset - length);
    range.deleteContents();
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
}

function deleteAdjacentToken(key: string) {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !selection.isCollapsed) return false;
    const range = selection.getRangeAt(0);
    const previous = key === "Backspace";
    const target = adjacentToken(range, previous);
    if (!target) return false;
    const caret = document.createTextNode("");
    target.replaceWith(caret);
    const nextRange = document.createRange();
    nextRange.setStart(caret, 0);
    nextRange.collapse(true);
    selection.removeAllRanges();
    selection.addRange(nextRange);
    return true;
}

function adjacentToken(range: Range, previous: boolean) {
    const container = range.startContainer;
    const offset = range.startOffset;
    if (container.nodeType === Node.TEXT_NODE) {
        const text = container.textContent || "";
        if (previous ? offset > 0 : offset < text.length) return null;
        return tokenSibling(container, previous);
    }
    const children = Array.from(container.childNodes);
    const node = children[previous ? offset - 1 : offset];
    return node instanceof HTMLElement && node.dataset.agentToken ? node : tokenSibling(node || container, previous);
}

function tokenSibling(node: Node, previous: boolean) {
    let current: Node | null = previous ? node.previousSibling : node.nextSibling;
    while (current?.nodeType === Node.TEXT_NODE && !(current.textContent || "").trim()) current = previous ? current.previousSibling : current.nextSibling;
    return current instanceof HTMLElement && current.dataset.agentToken ? current : null;
}

function syncSelectedMetadata(editor: HTMLElement, uploadScoped: boolean) {
    // 上传作用域（首页三模式）不动 canvasReferences：那里的 @ 标记指向输入框自己的素材，不是画布节点，
    // 拿文本里的 upload id 去筛画布引用会把用户在画布页选好的引用清空。
    if (!uploadScoped) {
        const state = useAgentStore.getState();
        const nodeIds = new Set(Array.from(editor.querySelectorAll<HTMLElement>("[data-agent-token-kind='resource']")).map((item) => item.dataset.nodeId));
        const references = state.canvasReferences.filter((item) => nodeIds.has(item.nodeId));
        if (references.length !== state.canvasReferences.length) state.setAgentState({ canvasReferences: references });
    }
    const selectedSkill = useAgentSkillStore.getState().selectedSkill;
    const skillName = editor.querySelector<HTMLElement>("[data-agent-token-kind='skill']")?.dataset.skillName;
    if (selectedSkill && skillName !== selectedSkill.name) useAgentSkillStore.getState().clearSelection();
}

function textBeforeCaret(editor: HTMLElement | null) {
    const selection = window.getSelection();
    if (!editor || !selection?.rangeCount) return "";
    const range = selection.getRangeAt(0).cloneRange();
    if (!editor.contains(range.startContainer)) return "";
    range.setStart(editor, 0);
    return range.toString();
}

function serializeEditor(editor: HTMLElement) {
    return serializeNodes(editor.childNodes).replace(/﻿/g, "");
}

function serializeNodes(nodes: NodeListOf<ChildNode>) {
    let result = "";
    nodes.forEach((node) => {
        if (node.nodeType === Node.TEXT_NODE) {
            result += node.textContent || "";
            return;
        }
        if (!(node instanceof HTMLElement)) return;
        const marker = node.dataset.agentToken;
        if (marker) result += marker;
        else if (node.tagName === "BR") result += "\n";
        else {
            if (["DIV", "P"].includes(node.tagName) && result && !result.endsWith("\n")) result += "\n";
            result += serializeNodes(node.childNodes);
        }
    });
    return result;
}
