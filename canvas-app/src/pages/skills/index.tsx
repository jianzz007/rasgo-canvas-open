import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { App, Input, Modal, Popconfirm, Select, Tooltip } from "antd";
import copyToClipboard from "copy-to-clipboard";
import {
    BookOpen,
    Check,
    Copy,
    Download,
    Eye,
    FileText,
    FileUp,
    PackageOpen,
    Pencil,
    Plus,
    Sparkles,
    Trash2,
    Upload,
    X,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { SlidingTabs, ToolbarSearchInput, type SlidingTabItem } from "@/components/ui/sliding-tabs";
import { CountBadge, SurfaceButton } from "@/components/ui/surface-controls";
import { listAllSkills, listSkills, saveSkill, SKILL_MAX_CHARS, SKILL_MAX_ITEMS, type SkillRecord } from "@/lib/agent/agent-memory";
import { BUILTIN_SKILLS, type SkillCategory } from "@/lib/agent/builtin-skills";
import { parseImportedSkillFile } from "@/lib/agent/skill-import";
import { SKILL_CARD_GRID_CLASS } from "@/lib/card-grid";
import { cn } from "@/lib/utils";
import { requireLogin } from "@/stores/use-auth-modal-store";
import { useAgentStore } from "@/stores/use-agent-store";
import { useThemeStore } from "@/stores/use-theme-store";

const LazyStreamdown = lazy(() => import("@/components/agent/lazy-streamdown"));

export const USE_SKILL_IN_CANVAS_EVENT = "rasgo:use-skill-in-canvas";

type CategoryFilter = "all" | SkillCategory;

type SkillDraft = {
    originalName: string;
    name: string;
    description: string;
    category: SkillCategory;
    coverUrl: string;
    content: string;
    files?: Array<{ path: string; content: string }>;
    /** 仅展示用：从内置技能「自建副本」时记录来源名（弹窗标题用），不参与同名放行——内置技能永不被覆盖。 */
    copyOf?: string;
};

const CATEGORY_ORDER: CategoryFilter[] = ["all", "portrait", "poster", "product", "workflow", "aesthetic", "custom"];

const CATEGORY_LABELS_ZH: Record<CategoryFilter, string> = {
    all: "全部",
    portrait: "人像角色",
    poster: "海报排版",
    product: "产品棚拍",
    workflow: "分镜视频",
    aesthetic: "审美规范",
    custom: "我的自建",
};

const CATEGORY_LABELS_EN: Record<CategoryFilter, string> = {
    all: "All",
    portrait: "Portrait",
    poster: "Poster",
    product: "Product",
    workflow: "Workflow",
    aesthetic: "Aesthetics",
    custom: "My Skills",
};

/** YAML 单引号标量：内部单引号写成两个、换行折成空格（与 skill-import.ts 的 readField 对称）。 */
function yamlQuote(value: string) {
    return `'${value.replace(/\r?\n/g, " ").replace(/'/g, "''")}'`;
}

export default function SkillsPage() {
    const { message, modal } = App.useApp();
    const navigate = useNavigate();
    const { i18n } = useTranslation();
    const isEn = i18n.language === "en-US";
    const isDark = useThemeStore((state) => state.theme) === "dark";

    const [skills, setSkills] = useState<SkillRecord[]>([]);
    const [loading, setLoading] = useState(true);
    const [category, setCategory] = useState<CategoryFilter>("all");
    const [keyword, setKeyword] = useState("");
    const [scrolled, setScrolled] = useState(false);
    const [detailSkill, setDetailSkill] = useState<SkillRecord | null>(null);
    const [detailSampleIdx, setDetailSampleIdx] = useState(0);
    const [detailMode, setDetailMode] = useState<"preview" | "source" | "files">("preview");
    const [detailFileIdx, setDetailFileIdx] = useState(0);
    const [draft, setDraft] = useState<SkillDraft | null>(null);
    const [saving, setSaving] = useState(false);
    const [copied, setCopied] = useState(false);
    const fileInputRef = useRef<HTMLInputElement>(null);

    const labels = isEn ? CATEGORY_LABELS_EN : CATEGORY_LABELS_ZH;

    const refresh = useCallback(async () => {
        setLoading(true);
        try {
            setSkills(await listAllSkills());
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        void refresh();
        const onChanged = () => void refresh();
        window.addEventListener("agent:skills-changed", onChanged);
        return () => window.removeEventListener("agent:skills-changed", onChanged);
    }, [refresh]);

    const tabItems = useMemo<SlidingTabItem<CategoryFilter>[]>(
        () =>
            CATEGORY_ORDER.map((key) => ({
                key,
                label: labels[key],
            })),
        [labels],
    );

    const filteredSkills = useMemo(() => {
        const kw = keyword.trim().toLowerCase();
        return skills.filter((item) => {
            if (category === "custom") {
                if (item.builtin) return false;
            } else if (category !== "all" && item.category !== category) {
                return false;
            }
            if (!kw) return true;
            return [item.name, item.description || "", item.source || "", item.content].some((field) =>
                field.toLowerCase().includes(kw),
            );
        });
    }, [category, keyword, skills]);

    const openDetail = (skill: SkillRecord) => {
        setDetailSkill(skill);
        setDetailSampleIdx(0);
        setDetailMode("preview");
        setCopied(false);
    };

    const openCreate = () => {
        requireLogin(() => {
            setDraft({
                originalName: "",
                name: "",
                description: "",
                category: "custom",
                coverUrl: "",
                content: "",
            });
        });
    };

    // 技能中心 ⑥（2026-12-09 方案 A 真副本）：内置技能默认名「X 副本」（已占用则「X 副本 2」…），
    // 总长守 saveSkill 的 40 字上限；副本独立存在，内置始终保留。
    const suggestCopyName = (base: string) => {
        const taken = new Set(skills.map((item) => item.name));
        const suffix = isEn ? " Copy" : " 副本";
        for (let n = 1; n < 100; n += 1) {
            const tail = n === 1 ? suffix : `${suffix} ${n}`;
            const candidate = `${base.slice(0, Math.max(1, 40 - tail.length))}${tail}`;
            if (!taken.has(candidate)) return candidate;
        }
        return `${base.slice(0, 40 - suffix.length)}${suffix}`;
    };

    const openEdit = (skill: SkillRecord) => {
        requireLogin(() => {
            setDraft({
                originalName: skill.builtin ? "" : skill.name,
                ...(skill.builtin ? { copyOf: skill.name } : {}),
                name: skill.builtin ? suggestCopyName(skill.name) : skill.name,
                description: skill.description || "",
                category: skill.category || "custom",
                coverUrl: skill.coverUrl || "",
                content: skill.content,
            });
        });
    };

    const handleImportFiles = async (files: FileList | File[] | null) => {
        const file = files?.[0];
        if (!file) return;
        requireLogin(async () => {
            try {
                const parsed = await parseImportedSkillFile(file);
                // 弹窗已打开时只替换内容与元信息，名称与原记录关联不变（编辑仍是编辑，不会变成新建）
                setDraft((prev) =>
                    prev
                        ? {
                              ...prev,
                              name: prev.name.trim() ? prev.name : parsed.name,
                              description: parsed.description || prev.description,
                              category: parsed.category || prev.category,
                              coverUrl: parsed.coverUrl || prev.coverUrl,
                              content: parsed.content,
                              files: parsed.files || prev.files,
                          }
                        : {
                              originalName: "",
                              name: parsed.name,
                              description: parsed.description || "",
                              category: parsed.category || "custom",
                              coverUrl: parsed.coverUrl || "",
                              content: parsed.content,
                              files: parsed.files,
                          },
                );
                if (parsed.content.length > SKILL_MAX_CHARS) {
                    message.warning(
                        isEn
                            ? `Parsed, but content exceeds ${SKILL_MAX_CHARS} characters — shorten before saving`
                            : `已解析，但内容超出 ${SKILL_MAX_CHARS} 字上限，精简后才能保存`,
                    );
                } else {
                    message.success(isEn ? "Skill parsed — review & save" : "已解析技能包，确认后即可保存");
                }
            } catch (error) {
                message.error(error instanceof Error ? error.message : isEn ? "Import failed" : "导入失败");
            }
        });
    };

    const handleSaveDraft = async () => {
        if (!draft) return;
        const name = draft.name.trim();
        const content = draft.content.trim();
        if (!name) {
            message.warning(isEn ? "Name is required" : "请填写技能名称");
            return;
        }
        if (!content) {
            message.warning(isEn ? "Skill content is required" : "请填写技能流程内容");
            return;
        }
        if (content.length > SKILL_MAX_CHARS) {
            message.warning(
                isEn
                    ? `Content exceeds ${SKILL_MAX_CHARS} characters, please shorten it`
                    : `流程内容超出 ${SKILL_MAX_CHARS} 字上限，请精简后再保存`,
            );
            return;
        }
        const userSkills = await listSkills();
        const renameFrom = draft.originalName && draft.originalName !== name ? draft.originalName : undefined;
        // 只有沿用本记录原名才允许同名写入；其余撞名一律拒绝，不做无声覆盖
        // 内置同名一律拒绝（下方 BUILTIN_SKILLS 校验），不再有 fromBuiltin 放行
        const keepsOwnName = Boolean(draft.originalName) && name === draft.originalName;
        if (!keepsOwnName) {
            if (userSkills.some((skill) => skill.name === name)) {
                message.warning(isEn ? `A custom skill named "${name}" already exists` : `已有同名自建技能「${name}」，请换个名称`);
                return;
            }
            if (BUILTIN_SKILLS.some((skill) => skill.name === name)) {
                message.warning(isEn ? `"${name}" is a built-in skill name` : `「${name}」与内置技能重名，请换个名称`);
                return;
            }
        }
        const replaced = new Set([name, renameFrom].filter(Boolean));
        const remaining = userSkills.filter((skill) => !replaced.has(skill.name));
        const overflow = remaining.length + 1 - SKILL_MAX_ITEMS;
        if (overflow > 0) {
            const victims = [...remaining]
                .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
                .slice(0, overflow)
                .map((skill) => skill.name);
            const confirmed = await new Promise<boolean>((resolve) => {
                modal.confirm({
                    title: isEn ? `Custom skill limit reached (${SKILL_MAX_ITEMS})` : `自建技能已达 ${SKILL_MAX_ITEMS} 条上限`,
                    content: isEn
                        ? `Saving will remove the least recently updated: ${victims.join(", ")}`
                        : `保存后将移除最久未更新的「${victims.join("」「")}」`,
                    okText: isEn ? "Save" : "保存",
                    cancelText: isEn ? "Cancel" : "取消",
                    okButtonProps: { danger: true },
                    centered: true,
                    onOk: () => resolve(true),
                    onCancel: () => resolve(false),
                });
            });
            if (!confirmed) return;
        }
        setSaving(true);
        try {
            const result = await saveSkill(name, content, {
                description: draft.description,
                category: draft.category,
                coverUrl: draft.coverUrl,
                ...(draft.files?.length ? { files: draft.files } : {}),
                ...(renameFrom ? { renameFrom } : {}),
            });
            if (result.evicted.length) {
                message.success(
                    isEn ? `Skill saved, removed: ${result.evicted.join(", ")}` : `技能已保存，已移除「${result.evicted.join("」「")}」`,
                );
            } else {
                message.success(isEn ? "Skill saved" : "技能已保存");
            }
            setDraft(null);
            await refresh();
        } catch {
            message.error(isEn ? "Save failed" : "保存失败，请重试");
        } finally {
            setSaving(false);
        }
    };

    const handleDeleteSkill = async (skill: SkillRecord) => {
        try {
            await saveSkill(skill.name, "");
        } catch {
            message.error(isEn ? "Delete failed" : "删除失败，请重试");
            return;
        }
        message.success(isEn ? "Removed custom skill" : "已删除自定义技能");
        if (detailSkill?.name === skill.name) setDetailSkill(null);
        await refresh();
    };

    // 「使用」（2026-12-09 用户拍板方案 A）：不再新建画布、不跳走——切到首页「创作」并落 Agent 模式，
    // 输入框预填 `$技能名 `。用户写完需求发送后才走既有 handleComposerSubmit 建画布生成，
    // 技能照常由 `$` 标记经 resolveSkillInvocation 加载。
    // 「rasgo:create-open-agent」是与 dashboard/index.tsx 的 CreateView 约定的一次性标记（读到即删）。
    const handleUseSkill = (skill: SkillRecord) => {
        requireLogin(() => {
            setDetailSkill(null);
            useAgentStore.getState().setAgentState({ prompt: `$${skill.name} ` });
            try { sessionStorage.setItem("rasgo:create-open-agent", "1"); } catch { /* ignore */ }
            navigate("/");
        });
    };

    const handleCopyContent = (skill: SkillRecord) => {
        copyToClipboard(skill.content);
        setCopied(true);
        message.success(isEn ? "Copied SKILL content" : "已复制技能流程全文");
        window.setTimeout(() => setCopied(false), 1800);
    };

    const handleExportMarkdown = (skill: SkillRecord) => {
        const frontmatter = [
            "---",
            `name: ${yamlQuote(skill.name)}`,
            skill.description ? `description: ${yamlQuote(skill.description)}` : null,
            skill.category ? `category: ${skill.category}` : null,
            skill.coverUrl ? `cover: ${yamlQuote(skill.coverUrl)}` : null,
            "---",
            "",
        ]
            .filter((line) => line !== null)
            .join("\n");
        const blob = new Blob([`${frontmatter}${skill.content}\n`], { type: "text/markdown;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `${skill.name}.SKILL.md`;
        link.click();
        URL.revokeObjectURL(url);
    };

    const detailImages = useMemo(() => {
        if (!detailSkill) return [];
        const imgs = [...(detailSkill.sampleImages || []), ...(detailSkill.coverUrl ? [detailSkill.coverUrl] : [])].filter(Boolean);
        return Array.from(new Set(imgs));
    }, [detailSkill]);

    return (
        <div
            className="relative flex h-full flex-col overflow-hidden"
            style={{
                backgroundColor: isDark ? "#101114" : "#f7f7f7",
                color: isDark ? "#f5f5f5" : "#171717",
            }}
        >
            <main
                className="min-h-0 flex-1 overflow-y-auto px-4 pb-16 sm:px-6"
                onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 12)}
            >
                <div className="w-full">
                    <div
                        className="sticky top-0 z-30 -mx-4 px-4 pb-3 pt-4 sm:-mx-6 sm:px-6"
                        style={{ backgroundColor: isDark ? "#101114" : "#f7f7f7" }}
                    >
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="flex items-center gap-2">
                                <h1
                                    className="!m-0 text-[19px] font-semibold leading-none tracking-tight"
                                    style={{ color: isDark ? "#f5f5f5" : "#141414" }}
                                >
                                    {isEn ? "Skill Center" : "技能中心"}
                                </h1>
                                <CountBadge count={filteredSkills.length} />
                            </div>
                            <div className="flex items-center gap-2">
                                <SurfaceButton onClick={() => requireLogin(() => fileInputRef.current?.click())}>
                                    <FileUp className="size-3.5" />
                                    <span>{isEn ? "Import" : "导入"}</span>
                                </SurfaceButton>
                                <SurfaceButton variant="primary" onClick={openCreate}>
                                    <Plus className="size-4" />
                                    <span>{isEn ? "New Skill" : "新建技能"}</span>
                                </SurfaceButton>
                            </div>
                        </div>

                        <div className="mt-3.5 flex flex-wrap items-center justify-between gap-3">
                            <SlidingTabs scrollable items={tabItems} value={category} onChange={setCategory} />
                            <ToolbarSearchInput
                                value={keyword}
                                onChange={setKeyword}
                                placeholder={isEn ? "Search skills" : "搜索技能"}
                                className="w-full shrink-0 sm:w-64 lg:w-72"
                            />
                        </div>

                        <div
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-x-0 top-full h-6 transition-opacity duration-200"
                            style={{
                                opacity: scrolled ? 1 : 0,
                                background: isDark
                                    ? "linear-gradient(to bottom, #101114 0%, rgba(16, 17, 20, 0.65) 45%, rgba(16, 17, 20, 0) 100%)"
                                    : "linear-gradient(to bottom, #f7f7f7 0%, rgba(247, 247, 247, 0.65) 45%, rgba(247, 247, 247, 0) 100%)",
                            }}
                        />
                    </div>

                    <section className="mt-5">
                        {loading ? (
                            <div className={SKILL_CARD_GRID_CLASS}>
                                {Array.from({ length: 8 }).map((_, idx) => (
                                    <div
                                        key={idx}
                                        className="overflow-hidden rounded-[12px] border"
                                        style={{
                                            backgroundColor: isDark ? "#18191e" : "#ffffff",
                                            borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)",
                                        }}
                                    >
                                        <div className="aspect-[4/3] animate-pulse bg-black/[0.04] dark:bg-white/[0.05]" />
                                        <div className="space-y-2 p-3.5">
                                            <div className="h-4 w-2/3 animate-pulse rounded bg-black/[0.06] dark:bg-white/[0.08]" />
                                            <div className="h-3 w-full animate-pulse rounded bg-black/[0.04] dark:bg-white/[0.05]" />
                                        </div>
                                    </div>
                                ))}
                            </div>
                        ) : filteredSkills.length ? (
                            <div className={SKILL_CARD_GRID_CLASS}>
                                {filteredSkills.map((skill) => (
                                    <SkillCard
                                        key={skill.name}
                                        skill={skill}
                                        isDark={isDark}
                                        isEn={isEn}
                                        categoryLabel={labels[skill.category || "custom"]}
                                        onOpen={() => openDetail(skill)}
                                        onUse={() => handleUseSkill(skill)}
                                        onEdit={() => openEdit(skill)}
                                        onDelete={() => void handleDeleteSkill(skill)}
                                    />
                                ))}
                            </div>
                        ) : (
                            <div
                                className="flex min-h-[260px] flex-col items-center justify-center gap-3 rounded-[12px] border border-dashed p-8 text-center"
                                style={{
                                    borderColor: isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.10)",
                                }}
                            >
                                <PackageOpen className="size-8 opacity-40" strokeWidth={1.5} />
                                <div className="text-sm opacity-65">
                                    {category === "custom"
                                        ? isEn
                                            ? "No custom skills"
                                            : "暂无自建技能"
                                        : isEn
                                          ? "No matching skills"
                                          : "没有找到匹配的技能"}
                                </div>
                                {category === "custom" ? (
                                    <div className="mt-1 flex items-center gap-2">
                                        <SurfaceButton size="sm" onClick={() => requireLogin(() => fileInputRef.current?.click())}>
                                            <Upload className="size-3.5" />
                                            <span>{isEn ? "Import" : "导入"}</span>
                                        </SurfaceButton>
                                        <SurfaceButton size="sm" variant="primary" onClick={openCreate}>
                                            <Plus className="size-3.5" />
                                            <span>{isEn ? "New Skill" : "新建技能"}</span>
                                        </SurfaceButton>
                                    </div>
                                ) : null}
                            </div>
                        )}
                    </section>
                </div>
            </main>

            <input
                ref={fileInputRef}
                type="file"
                accept=".skill,.zip,.md,.markdown,.txt"
                className="hidden"
                onChange={(e) => {
                    void handleImportFiles(e.target.files);
                    e.target.value = "";
                }}
            />

            {/* 双栏技能详情弹窗 */}
            <Modal
                open={Boolean(detailSkill)}
                onCancel={() => setDetailSkill(null)}
                footer={null}
                centered
                width={940}
                closable={false}
                styles={{ body: { padding: 0 } }}
            >
                {detailSkill ? (
                    <div
                        className="relative flex max-h-[84vh] flex-col overflow-hidden rounded-[12px] md:h-[min(82vh,640px)] md:flex-row"
                        style={{
                            backgroundColor: isDark ? "#18191e" : "#ffffff",
                            color: isDark ? "#f5f5f5" : "#171717",
                        }}
                    >
                        <button
                            type="button"
                            onClick={() => setDetailSkill(null)}
                            aria-label={isEn ? "Close" : "关闭"}
                            className="absolute right-3.5 top-3.5 z-20 grid size-8 cursor-pointer place-items-center rounded-[8px] backdrop-blur transition hover:opacity-85"
                            style={{
                                backgroundColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)",
                                color: isDark ? "#e5e5e5" : "#262626",
                            }}
                        >
                            <X className="size-4" />
                        </button>

                        {/* 左栏：样图 / 方法骨架 */}
                        <div
                            className="flex shrink-0 flex-col justify-between p-4 md:w-[46%]"
                            style={{
                                borderRight: isDark ? "1px solid rgba(255,255,255,0.07)" : "1px solid rgba(0,0,0,0.06)",
                                backgroundColor: isDark ? "rgba(0,0,0,0.16)" : "rgba(0,0,0,0.015)",
                            }}
                        >
                            {detailImages.length ? (
                                <>
                                    <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-xl bg-black/5 dark:bg-black/30">
                                        <img
                                            src={detailImages[Math.min(detailSampleIdx, detailImages.length - 1)]}
                                            alt={detailSkill.name}
                                            className="max-h-[42vh] w-full rounded-xl object-contain md:max-h-full"
                                        />
                                    </div>
                                    {detailImages.length > 1 ? (
                                        <div className="mt-3 flex items-center gap-2 overflow-x-auto pb-0.5">
                                            {detailImages.map((src, idx) => (
                                                <button
                                                    key={src}
                                                    type="button"
                                                    onClick={() => setDetailSampleIdx(idx)}
                                                    className={cn(
                                                        "size-14 shrink-0 cursor-pointer overflow-hidden rounded-lg border-2 transition",
                                                        idx === detailSampleIdx
                                                            ? "border-neutral-900 dark:border-neutral-100"
                                                            : "border-transparent opacity-60 hover:opacity-100",
                                                    )}
                                                >
                                                    <img src={src} alt="" className="size-full object-cover" />
                                                </button>
                                            ))}
                                        </div>
                                    ) : null}
                                </>
                            ) : (
                                <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-black/10 p-6 text-center dark:border-white/10">
                                    <PackageOpen className="size-10 opacity-35" strokeWidth={1.4} />
                                    <div className="text-sm font-medium">{detailSkill.name}</div>
                                    {detailSkill.description ? (
                                        <div className="max-w-xs text-xs leading-5 opacity-65">{detailSkill.description}</div>
                                    ) : null}
                                </div>
                            )}

                            {detailSkill.steps?.length ? (
                                <div
                                    className="mt-3 rounded-xl border p-3"
                                    style={{
                                        backgroundColor: isDark ? "rgba(255,255,255,0.04)" : "rgba(255,255,255,0.85)",
                                        borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)",
                                    }}
                                >
                                    <div className="mb-2 text-[11px] font-medium opacity-55">
                                        {isEn ? "Workflow Skeleton" : "方法骨架"}
                                    </div>
                                    <div className="space-y-1.5">
                                        {detailSkill.steps.map((step, idx) => (
                                            <div key={step} className="flex items-center gap-2 text-xs">
                                                <span className="inline-flex h-4 min-w-5 items-center justify-center rounded bg-black/[0.06] px-1 text-[10px] font-semibold tabular-nums dark:bg-white/[0.10]">
                                                    {String(idx + 1).padStart(2, "0")}
                                                </span>
                                                <span className="min-w-0 flex-1 truncate">{step}</span>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            ) : null}
                        </div>

                        {/* 右栏：元信息 + Markdown 文档 + 动作条 */}
                        <div className="flex min-h-0 flex-1 flex-col p-5 pr-6">
                            <div className="pr-8">
                                <div className="flex flex-wrap items-center gap-2">
                                    <h2 className="!m-0 text-lg font-semibold leading-snug">{detailSkill.name}</h2>
                                    <span className="rounded-[6px] bg-black/[0.055] px-2 py-0.5 text-[11px] font-medium opacity-75 dark:bg-white/[0.09]">
                                        {labels[detailSkill.category || "custom"]}
                                    </span>
                                    {!detailSkill.builtin ? (
                                        <span className="rounded-[6px] bg-black/[0.055] px-2 py-0.5 text-[11px] font-medium opacity-75 dark:bg-white/[0.09]">
                                            {isEn ? "Custom" : "自定义"}
                                        </span>
                                    ) : null}
                                </div>
                                {detailSkill.description ? (
                                    <p className="mt-1.5 text-xs leading-5 opacity-70">{detailSkill.description}</p>
                                ) : null}
                                {detailSkill.source ? (
                                    <div className="mt-1 text-[11px] opacity-45">{detailSkill.source}</div>
                                ) : null}
                            </div>

                            <div className="mt-3 flex items-center justify-between gap-2">
                                <SlidingTabs
                                    size="sm"
                                    value={detailMode}
                                    onChange={(next) => {
                                        setDetailMode(next);
                                        if (next === "files") setDetailFileIdx(0);
                                    }}
                                    items={[
                                        { key: "preview", label: isEn ? "Preview" : "预览" },
                                        { key: "source", label: isEn ? "Source" : "源码" },
                                        {
                                            key: "files",
                                            label: isEn
                                                ? `Files (${detailSkill.files?.length || 1})`
                                                : `文件 (${detailSkill.files?.length || 1})`,
                                        },
                                    ]}
                                />
                                <div className="flex items-center gap-1.5">
                                    <Tooltip title={isEn ? "Copy" : "复制"}>
                                        <SurfaceButton size="icon-sm" onClick={() => handleCopyContent(detailSkill)} aria-label="Copy">
                                            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                                        </SurfaceButton>
                                    </Tooltip>
                                    <Tooltip title={isEn ? "Export" : "导出"}>
                                        <SurfaceButton size="icon-sm" onClick={() => handleExportMarkdown(detailSkill)} aria-label="Export">
                                            <Download className="size-3.5" />
                                        </SurfaceButton>
                                    </Tooltip>
                                    <Tooltip title={detailSkill.builtin ? (isEn ? "Duplicate & Edit" : "自建副本") : (isEn ? "Edit" : "编辑")}>
                                        <SurfaceButton size="icon-sm" onClick={() => openEdit(detailSkill)} aria-label="Edit">
                                            <Pencil className="size-3.5" />
                                        </SurfaceButton>
                                    </Tooltip>
                                    {!detailSkill.builtin ? (
                                        <Popconfirm
                                            title={isEn ? `Delete "${detailSkill.name}"?` : `确定删除「${detailSkill.name}」？`}
                                            onConfirm={() => void handleDeleteSkill(detailSkill)}
                                        >
                                            <SurfaceButton size="icon-sm" variant="danger" aria-label="Delete">
                                                <Trash2 className="size-3.5" />
                                            </SurfaceButton>
                                        </Popconfirm>
                                    ) : null}
                                </div>
                            </div>

                            <div
                                className="thin-scrollbar mt-3 min-h-0 flex-1 overflow-y-auto rounded-[10px] border p-3.5 text-xs leading-6"
                                style={{
                                    borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)",
                                    backgroundColor: isDark ? "rgba(255,255,255,0.025)" : "rgba(0,0,0,0.02)",
                                }}
                            >
                                {detailMode === "preview" ? (
                                    <Suspense key={detailSkill.name} fallback={<div className="whitespace-pre-wrap">{detailSkill.content}</div>}>
                                        <div className="agent-streamdown max-w-none text-xs leading-6">
                                            <LazyStreamdown>{detailSkill.content}</LazyStreamdown>
                                        </div>
                                    </Suspense>
                                ) : detailMode === "files" ? (
                                    (() => {
                                        const pkgFiles = detailSkill.files?.length
                                            ? detailSkill.files
                                            : [{ path: "SKILL.md", content: detailSkill.content }];
                                        const active = pkgFiles[Math.min(detailFileIdx, pkgFiles.length - 1)] || pkgFiles[0];
                                        return (
                                            <div className="flex h-full min-h-[240px] flex-col gap-3 sm:flex-row">
                                                <div
                                                    className="thin-scrollbar w-full shrink-0 space-y-1 overflow-y-auto border-b pb-2 sm:w-44 sm:border-b-0 sm:border-r sm:pb-0 sm:pr-2.5"
                                                    style={{ borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)" }}
                                                >
                                                    {pkgFiles.map((f, idx) => (
                                                        <button
                                                            key={f.path}
                                                            type="button"
                                                            onClick={() => setDetailFileIdx(idx)}
                                                            className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[11.5px] transition"
                                                            style={{
                                                                backgroundColor:
                                                                    idx === detailFileIdx
                                                                        ? isDark
                                                                            ? "rgba(255,255,255,0.10)"
                                                                            : "rgba(0,0,0,0.07)"
                                                                        : "transparent",
                                                                color:
                                                                    idx === detailFileIdx
                                                                        ? isDark
                                                                            ? "#fafafa"
                                                                            : "#171717"
                                                                        : isDark
                                                                          ? "#a3a3a3"
                                                                          : "#525252",
                                                            }}
                                                            title={f.path}
                                                        >
                                                            <FileText className="size-3 shrink-0 opacity-70" />
                                                            <span className="truncate font-mono">{f.path}</span>
                                                        </button>
                                                    ))}
                                                </div>
                                                <pre className="thin-scrollbar m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words font-mono text-[11.5px] leading-5">
                                                    {active?.content || ""}
                                                </pre>
                                            </div>
                                        );
                                    })()
                                ) : (
                                    <pre className="m-0 whitespace-pre-wrap break-words font-mono text-[11.5px] leading-5">
                                        {detailSkill.content}
                                    </pre>
                                )}
                            </div>

                            <div className="mt-4 flex items-center justify-end gap-2">
                                <SurfaceButton variant="primary" onClick={() => handleUseSkill(detailSkill)}>
                                    <Sparkles className="size-3.5" />
                                    <span>{isEn ? "Use" : "使用"}</span>
                                </SurfaceButton>
                            </div>
                        </div>
                    </div>
                ) : null}
            </Modal>

            {/* 新建 / 编辑 / 导入确认弹窗 */}
            <Modal
                open={Boolean(draft)}
                title={draft?.originalName ? (isEn ? "Edit Skill" : "编辑技能") : draft?.copyOf ? (isEn ? "Duplicate Skill" : "自建副本") : isEn ? "New Skill" : "新建技能"}
                onCancel={() => setDraft(null)}
                onOk={() => void handleSaveDraft()}
                confirmLoading={saving}
                okText={isEn ? "Save" : "保存"}
                cancelText={isEn ? "Cancel" : "取消"}
                centered
                width={620}
            >
                {draft ? (
                    <div className="space-y-3.5 pt-2">
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <div>
                                <div className="mb-1 text-xs font-medium opacity-70">{isEn ? "Name" : "名称"}</div>
                                <Input
                                    value={draft.name}
                                    maxLength={40}
                                    placeholder={isEn ? "e.g. Editorial Portrait" : "如：产品视觉棚拍"}
                                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                                />
                            </div>
                            <div>
                                <div className="mb-1 text-xs font-medium opacity-70">{isEn ? "Category" : "分类"}</div>
                                <Select
                                    className="w-full"
                                    value={draft.category}
                                    onChange={(val) => setDraft({ ...draft, category: val })}
                                    options={(["portrait", "poster", "product", "workflow", "aesthetic", "custom"] as SkillCategory[]).map((cat) => ({
                                        value: cat,
                                        label: labels[cat],
                                    }))}
                                />
                            </div>
                        </div>
                        <div>
                            <div className="mb-1 text-xs font-medium opacity-70">{isEn ? "Summary" : "简介"}</div>
                            <Input
                                value={draft.description}
                                maxLength={140}
                                placeholder={isEn ? "Applicable scenarios" : "简述适用场景"}
                                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                            />
                        </div>
                        <div>
                            <div className="mb-1 text-xs font-medium opacity-70">{isEn ? "Cover Image" : "封面图"}</div>
                            <Input
                                value={draft.coverUrl}
                                placeholder="https://..."
                                onChange={(e) => setDraft({ ...draft, coverUrl: e.target.value })}
                            />
                        </div>
                        <div>
                            <div className="mb-1 flex items-center justify-between">
                                <span className="text-xs font-medium opacity-70">{isEn ? "Workflow" : "流程内容"}</span>
                                <button
                                    type="button"
                                    onClick={() => fileInputRef.current?.click()}
                                    className="inline-flex cursor-pointer items-center gap-1 text-xs opacity-65 transition hover:opacity-100"
                                >
                                    <FileUp className="size-3" />
                                    <span>{isEn ? "Import file" : "导入文件"}</span>
                                </button>
                            </div>
                            <Input.TextArea
                                rows={10}
                                value={draft.content}
                                placeholder={isEn ? "Enter Markdown steps or rules" : "输入 Markdown 流程或规则"}
                                status={draft.content.trim().length > SKILL_MAX_CHARS ? "error" : undefined}
                                onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                            />
                            <div
                                className={cn(
                                    "mt-1 text-right text-[12px] tabular-nums",
                                    draft.content.trim().length > SKILL_MAX_CHARS ? "text-red-500" : "opacity-50",
                                )}
                            >
                                {draft.content.trim().length} / {SKILL_MAX_CHARS}
                            </div>
                        </div>
                    </div>
                ) : null}
            </Modal>
        </div>
    );
}

function SkillCard({
    skill,
    isDark,
    isEn,
    categoryLabel,
    onOpen,
    onUse,
    onEdit,
    onDelete,
}: {
    skill: SkillRecord;
    isDark: boolean;
    isEn: boolean;
    categoryLabel: string;
    onOpen: () => void;
    onUse: () => void;
    onEdit: () => void;
    onDelete: () => void;
}) {
    const [imgFailed, setImgFailed] = useState(false);
    const hasCover = Boolean(skill.coverUrl && !imgFailed);

    return (
        <article
            onClick={onOpen}
            className="group flex cursor-pointer flex-col overflow-hidden rounded-[12px] border transition-colors"
            style={{
                backgroundColor: isDark ? "#18191e" : "#ffffff",
                borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)",
            }}
        >
            <div className="relative aspect-[4/3] w-full overflow-hidden bg-black/[0.03] dark:bg-white/[0.04]">
                {hasCover ? (
                    <img
                        src={skill.coverUrl}
                        alt={skill.name}
                        loading="lazy"
                        decoding="async"
                        onError={() => setImgFailed(true)}
                        className="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                    />
                ) : (
                    <div className="flex size-full flex-col items-center justify-center gap-2 px-4 text-center">
                        <BookOpen className="size-7 opacity-35" strokeWidth={1.5} />
                        <span className="line-clamp-2 text-xs font-medium opacity-60">{skill.name}</span>
                    </div>
                )}

                <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between p-2.5">
                    <span
                        className="rounded-[6px] border border-white/14 px-2 py-0.5 text-[11px] font-medium backdrop-blur-md"
                        style={{
                            backgroundColor: "rgba(18,18,20,0.68)",
                            color: "#f5f5f5",
                        }}
                    >
                        {categoryLabel}
                    </span>
                    {!skill.builtin ? (
                        <span
                            className="rounded-[6px] border border-white/14 px-2 py-0.5 text-[11px] font-medium backdrop-blur-md"
                            style={{
                                backgroundColor: "rgba(18,18,20,0.68)",
                                color: "#f5f5f5",
                            }}
                        >
                            {isEn ? "Custom" : "自建"}
                        </span>
                    ) : skill.badge === "stable" ? (
                        <span
                            className="rounded-[6px] border border-white/14 px-2 py-0.5 text-[11px] font-medium backdrop-blur-md"
                            style={{
                                backgroundColor: "rgba(18,18,20,0.68)",
                                color: "#f5f5f5",
                            }}
                        >
                            {isEn ? "Stable" : "稳定复现"}
                        </span>
                    ) : null}
                </div>

                {/* 悬停快速操作栏 */}
                <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-end gap-1.5 bg-gradient-to-t from-black/65 via-black/20 to-transparent p-2.5 pt-8 opacity-0 transition-opacity duration-200 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
                    <button
                        type="button"
                        onClick={(e) => {
                            e.stopPropagation();
                            onOpen();
                        }}
                        className="pointer-events-auto inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] border px-2.5 text-xs font-medium shadow-sm backdrop-blur-md transition hover:opacity-90"
                        style={{
                            backgroundColor: "rgba(18,18,20,0.74)",
                            borderColor: "rgba(255,255,255,0.16)",
                            color: "#f5f5f5",
                        }}
                    >
                        <Eye className="size-3.5" />
                        <span>{isEn ? "Details" : "详情"}</span>
                    </button>
                    <button
                        type="button"
                        onClick={(e) => {
                            e.stopPropagation();
                            onUse();
                        }}
                        className="pointer-events-auto inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] border px-2.5 text-xs font-medium shadow-sm backdrop-blur-md transition hover:opacity-90"
                        style={{
                            backgroundColor: "rgba(18,18,20,0.88)",
                            borderColor: "rgba(255,255,255,0.24)",
                            color: "#fafafa",
                        }}
                    >
                        <Sparkles className="size-3.5" />
                        <span>{isEn ? "Use" : "使用"}</span>
                    </button>
                </div>
            </div>

            <div className="flex flex-1 flex-col p-3.5">
                <div className="flex items-center justify-between gap-2">
                    <h3 className="!m-0 min-w-0 flex-1 truncate text-[14px] font-semibold leading-snug">{skill.name}</h3>
                    {!skill.builtin ? (
                        <div className="flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
                            <button
                                type="button"
                                onClick={onEdit}
                                aria-label={isEn ? "Edit" : "编辑"}
                                className="grid size-6 cursor-pointer place-items-center rounded-[6px] opacity-55 transition hover:bg-black/[0.06] hover:opacity-100 dark:hover:bg-white/[0.1]"
                            >
                                <Pencil className="size-3" />
                            </button>
                            <Popconfirm
                                title={isEn ? `Delete "${skill.name}"?` : `确定删除「${skill.name}」？`}
                                onConfirm={onDelete}
                            >
                                <button
                                    type="button"
                                    aria-label={isEn ? "Delete" : "删除"}
                                    className="grid size-6 cursor-pointer place-items-center rounded-[6px] text-red-500 opacity-65 transition hover:bg-red-500/10 hover:opacity-100"
                                >
                                    <Trash2 className="size-3" />
                                </button>
                            </Popconfirm>
                        </div>
                    ) : null}
                </div>
                <p className="!mb-0 mt-1 line-clamp-2 text-xs leading-5 opacity-60">
                    {skill.description || (isEn ? `${skill.content.length} chars` : `${skill.content.length} 字`)}
                </p>
            </div>
        </article>
    );
}
