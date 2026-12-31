import { useEffect, useMemo, useState } from "react";
import { Modal } from "antd";
import { ChevronDown, X } from "lucide-react";

import type { AnnouncementItem } from "@/services/api/announcements";
import { useThemeStore } from "@/stores/use-theme-store";

type SectionTag = "new" | "improve" | "notice";

type SectionBlock =
    | { type: "p"; text: string }
    | { type: "ul"; items: string[] };

type ParsedSection = {
    tag: SectionTag;
    heading: string;
    blocks: SectionBlock[];
};

const EMOJI_HEAD = /^[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]+/u;
const BULLET_PREFIX = /^[·•\-*]\s*/;

function formatDate(iso: string) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}.${m}.${d}`;
}

function inferTag(heading: string): SectionTag {
    if (/(上线|新增|发布|工坊|工作台|推出|开放)/.test(heading)) return "new";
    if (/(通知|提醒|维护|公告)/.test(heading)) return "notice";
    return "improve";
}

function parseBodySections(body: string): ParsedSection[] {
    const lines = body
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);

    const sections: ParsedSection[] = [];
    let current: ParsedSection | null = null;

    const ensureSection = () => {
        if (!current) {
            current = { tag: "improve", heading: "", blocks: [] };
            sections.push(current);
        }
        return current;
    };

    for (const raw of lines) {
        if (EMOJI_HEAD.test(raw) && raw.length <= 28) {
            const heading = raw.replace(EMOJI_HEAD, "").trim();
            current = { tag: inferTag(heading), heading, blocks: [] };
            sections.push(current);
            continue;
        }
        if (/^【[^】]{1,20}】$/.test(raw)) {
            const heading = raw.slice(1, -1).trim();
            current = { tag: inferTag(heading), heading, blocks: [] };
            sections.push(current);
            continue;
        }
        const target = ensureSection();
        if (BULLET_PREFIX.test(raw)) {
            const text = raw.replace(BULLET_PREFIX, "").trim();
            const last = target.blocks[target.blocks.length - 1];
            if (last && last.type === "ul") {
                last.items.push(text);
            } else {
                target.blocks.push({ type: "ul", items: [text] });
            }
        } else {
            target.blocks.push({ type: "p", text: raw });
        }
    }

    return sections;
}

const TAG_META: Record<SectionTag, { label: string; darkBg: string; darkFg: string; lightBg: string; lightFg: string }> = {
    new: {
        label: "新功能",
        darkBg: "rgba(16, 185, 129, 0.14)",
        darkFg: "#6ee7b7",
        lightBg: "rgba(5, 150, 105, 0.09)",
        lightFg: "#047857",
    },
    improve: {
        label: "优化",
        darkBg: "rgba(59, 130, 246, 0.14)",
        darkFg: "#7cb4ff",
        lightBg: "rgba(37, 99, 235, 0.09)",
        lightFg: "#1d4ed8",
    },
    notice: {
        label: "通知",
        darkBg: "rgba(245, 158, 11, 0.14)",
        darkFg: "#fcd34d",
        lightBg: "rgba(217, 119, 6, 0.09)",
        lightFg: "#b45309",
    },
};

/**
 * 更新动态居中弹窗：
 * - 居中弹出、合理宽度（580px）与内容滚动高度（max-h 64vh）；
 * - 暂不设分类筛选 Tab，统一展示全部更新批次，默认展开未读或最新一期；
 * - 严格保持正文段落与列表的原始顺序，自动识别语义标签并清理旧 emoji / `·` 前缀。
 */
export function AnnouncementModal({
    open,
    onClose,
    items,
    newIds,
}: {
    open: boolean;
    onClose: () => void;
    items: AnnouncementItem[];
    newIds: string[];
}) {
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const newSet = useMemo(() => new Set(newIds), [newIds]);
    const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());

    useEffect(() => {
        if (!open || !items.length) return;
        const initial = new Set<string>();
        const unread = items.filter((item) => newSet.has(item.id)).map((item) => item.id);
        if (unread.length) {
            unread.forEach((id) => initial.add(id));
        } else {
            initial.add(items[0].id);
        }
        setExpandedIds(initial);
    }, [open, items, newSet]);

    const toggleExpand = (id: string) => {
        setExpandedIds((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const panelBg = isDark ? "#15161a" : "#ffffff";
    const cardBg = isDark ? "rgba(255, 255, 255, 0.036)" : "#f4f5f8";
    const dividerColor = isDark ? "rgba(255, 255, 255, 0.065)" : "rgba(15, 23, 42, 0.065)";
    const textPrimary = isDark ? "#f3f4f6" : "#141518";
    const textSecondary = isDark ? "#b9bec8" : "#4b505c";
    const textMuted = isDark ? "#7c8290" : "#767c8a";
    const dotFaint = isDark ? "#575c68" : "#9ca3af";
    const unreadColor = isDark ? "#7cb4ff" : "#2563eb";
    const unreadBg = isDark ? "rgba(59, 130, 246, 0.14)" : "rgba(37, 99, 235, 0.09)";

    return (
        <Modal
            open={open}
            onCancel={onClose}
            footer={null}
            closable={false}
            width={720}
            centered
            destroyOnHidden
            styles={{
                mask: {
                    backgroundColor: isDark ? "rgba(0, 0, 0, 0.45)" : "rgba(15, 23, 42, 0.18)",
                    backdropFilter: "blur(3px)",
                },
                container: {
                    background: panelBg,
                    padding: 0,
                    borderRadius: 16,
                    overflow: "hidden",
                    boxShadow: isDark
                        ? "0 28px 80px rgba(0, 0, 0, 0.62), 0 0 0 1px rgba(255, 255, 255, 0.08)"
                        : "0 24px 64px rgba(15, 23, 42, 0.16), 0 0 0 1px rgba(15, 23, 42, 0.06)",
                },
                body: {
                    padding: 0,
                },
            }}
        >
            {/* 极简顶栏 */}
            <div
                className="flex items-center justify-between px-6 py-4"
                style={{ borderBottom: `1px solid ${dividerColor}` }}
            >
                <div className="flex items-center gap-2">
                    <span className="text-[15px] font-semibold tracking-tight" style={{ color: textPrimary }}>
                        更新动态
                    </span>
                    {newIds.length > 0 ? (
                        <span
                            className="rounded-full px-1.5 py-0.5 text-[10.5px] font-medium leading-none"
                            style={{ background: unreadBg, color: unreadColor }}
                        >
                            {newIds.length} 条未读
                        </span>
                    ) : null}
                </div>
                <button
                    type="button"
                    aria-label="关闭"
                    onClick={onClose}
                    className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-lg transition hover:bg-black/5 dark:hover:bg-white/10"
                    style={{ color: textMuted }}
                >
                    <X className="size-4" />
                </button>
            </div>

            {/* 公告折叠卡片流 */}
            <div className="thin-scrollbar max-h-[68vh] space-y-3 overflow-y-auto px-6 py-4">
                {items.length === 0 ? (
                    <div className="py-16 text-center text-xs" style={{ color: textMuted }}>
                        暂无更新公告
                    </div>
                ) : (
                    items.map((item) => {
                        const isNew = newSet.has(item.id);
                        const expanded = expandedIds.has(item.id);
                        const sections = parseBodySections(item.body);

                        return (
                            <article
                                key={item.id}
                                className="overflow-hidden rounded-xl transition"
                                style={{ background: cardBg }}
                            >
                                <button
                                    type="button"
                                    onClick={() => toggleExpand(item.id)}
                                    className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition hover:opacity-90"
                                >
                                    <div className="min-w-0 flex-1">
                                        <div className="flex items-center gap-2">
                                            {isNew ? (
                                                <span
                                                    className="size-1.5 shrink-0 rounded-full"
                                                    style={{ background: unreadColor }}
                                                />
                                            ) : null}
                                            <span
                                                className="font-mono text-[11px] tabular-nums"
                                                style={{ color: textMuted }}
                                            >
                                                {formatDate(item.createdAt)}
                                            </span>
                                            {isNew ? (
                                                <span
                                                    className="text-[10.5px] font-medium"
                                                    style={{ color: unreadColor }}
                                                >
                                                    最新
                                                </span>
                                            ) : null}
                                        </div>
                                        <div
                                            className="mt-1 truncate text-[14px] font-semibold leading-snug tracking-tight"
                                            style={{ color: textPrimary, margin: "4px 0 0 0" }}
                                        >
                                            {item.title}
                                        </div>
                                    </div>
                                    <ChevronDown
                                        className={`size-4 shrink-0 transition-transform duration-200 ${
                                            expanded ? "rotate-180" : ""
                                        }`}
                                        style={{ color: textMuted }}
                                    />
                                </button>

                                {expanded ? (
                                    <div
                                        className="space-y-4 px-5 pb-4 pt-3.5"
                                        style={{ borderTop: `1px solid ${dividerColor}` }}
                                    >
                                        {sections.map((sec, sIdx) => {
                                            const meta = TAG_META[sec.tag];
                                            return (
                                                <section key={sIdx} className="space-y-1.5">
                                                    {sec.heading ? (
                                                        <div className="flex items-center gap-2" style={{ minHeight: 20 }}>
                                                            <span
                                                                className="inline-flex shrink-0 items-center justify-center rounded-md px-1.5 text-[10.5px] font-medium"
                                                                style={{
                                                                    height: 20,
                                                                    lineHeight: 1,
                                                                    margin: 0,
                                                                    background: isDark ? meta.darkBg : meta.lightBg,
                                                                    color: isDark ? meta.darkFg : meta.lightFg,
                                                                }}
                                                            >
                                                                {meta.label}
                                                            </span>
                                                            <span
                                                                role="heading"
                                                                aria-level={4}
                                                                className="text-[13.5px] font-semibold tracking-tight"
                                                                style={{
                                                                    color: textPrimary,
                                                                    margin: 0,
                                                                    padding: 0,
                                                                    lineHeight: "20px",
                                                                }}
                                                            >
                                                                {sec.heading}
                                                            </span>
                                                        </div>
                                                    ) : null}
                                                    {sec.blocks.map((blk, bIdx) =>
                                                        blk.type === "p" ? (
                                                            <p
                                                                key={bIdx}
                                                                className="text-[13px] leading-[1.72]"
                                                                style={{ color: textSecondary }}
                                                            >
                                                                {blk.text}
                                                            </p>
                                                        ) : (
                                                            <ul key={bIdx} className="space-y-1.5 py-0.5">
                                                                {blk.items.map((text, iIdx) => (
                                                                    <li
                                                                        key={iIdx}
                                                                        className="flex items-start gap-2.5 text-[13px] leading-[1.68]"
                                                                        style={{ color: textSecondary }}
                                                                    >
                                                                        <span
                                                                            className="mt-[8.5px] size-1 shrink-0 rounded-full"
                                                                            style={{ background: dotFaint }}
                                                                        />
                                                                        <span>{text}</span>
                                                                    </li>
                                                                ))}
                                                            </ul>
                                                        ),
                                                    )}
                                                </section>
                                            );
                                        })}
                                    </div>
                                ) : null}
                            </article>
                        );
                    })
                )}
            </div>
        </Modal>
    );
}
