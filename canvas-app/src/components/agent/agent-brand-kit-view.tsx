import { useCallback, useEffect, useRef, useState } from "react";
import { App, Button, Input, Modal, Popconfirm } from "antd";
import { Check, Download, Palette, Plus, Trash2, Upload } from "lucide-react";

import { useSettingsPalette } from "@/components/settings-panel-primitives";
import {
    deleteCustomBrandKit,
    exportBrandKitPackage,
    getActiveBrandKitId,
    listAllBrandKits,
    parseBrandKitPackage,
    saveCustomBrandKit,
    setActiveBrandKit,
    subscribeBrandKits,
    type BrandKit,
} from "@/lib/agent/brand-kits";
import { useAgentStore } from "@/stores/use-agent-store";

function emptyKit(): BrandKit {
    return {
        id: "",
        name: "",
        category: "自定义",
        colors: {
            primary: "#18181B",
            secondary: "#71717A",
            accent: "#0EA5E9",
            background: "#FFFFFF",
            text: "#18181B",
        },
        typography: {
            display: "现代无衬线",
            body: "清晰无衬线",
        },
        tone: [],
        rules: "",
        avoid: [],
        updatedAt: Date.now(),
    };
}

export function AgentBrandKitView() {
    const p = useSettingsPalette();
    const { message } = App.useApp();
    const projectId = useAgentStore((state) => state.canvasContext?.snapshot.projectId || "");
    const [kits, setKits] = useState<BrandKit[]>([]);
    const [activeId, setActiveId] = useState<string | null>(null);
    const [editorOpen, setEditorOpen] = useState(false);
    const [draft, setDraft] = useState<BrandKit>(emptyKit);
    const [toneText, setToneText] = useState("");
    const [avoidText, setAvoidText] = useState("");
    const fileInputRef = useRef<HTMLInputElement>(null);

    const refresh = useCallback(async () => {
        const [all, current] = await Promise.all([listAllBrandKits(), getActiveBrandKitId(projectId)]);
        setKits(all);
        setActiveId(current);
    }, [projectId]);

    useEffect(() => {
        void refresh();
        return subscribeBrandKits(() => {
            void refresh();
        });
    }, [refresh]);

    const handleToggleActive = async (kit: BrandKit) => {
        if (!projectId) {
            message.warning("请先打开画布");
            return;
        }
        const nextId = activeId === kit.id ? null : kit.id;
        await setActiveBrandKit(projectId, nextId);
        setActiveId(nextId);
        message.success(nextId ? `已启用「${kit.name}」` : "已停用品牌套件");
    };

    const openEditor = (kit?: BrandKit) => {
        const target = kit ? { ...kit, colors: { ...kit.colors }, typography: { ...kit.typography } } : emptyKit();
        setDraft(target);
        setToneText((target.tone || []).join("、"));
        setAvoidText((target.avoid || []).join("、"));
        setEditorOpen(true);
    };

    const handleSave = async () => {
        if (!draft.name.trim()) {
            message.warning("请填写品牌名称");
            return;
        }
        const splitTags = (raw: string) => raw.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean);
        await saveCustomBrandKit({
            ...draft,
            id: draft.builtin ? "" : draft.id,
            tone: splitTags(toneText),
            avoid: splitTags(avoidText),
        });
        setEditorOpen(false);
        message.success("已保存品牌套件");
    };

    const handleExport = (kit: BrandKit) => {
        const blob = new Blob([exportBrandKitPackage(kit)], { type: "application/json;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${kit.name || "brand"}.brand.json`;
        a.click();
        URL.revokeObjectURL(url);
    };

    const handleImportFile = async (file: File | undefined) => {
        if (!file) return;
        const text = await file.text();
        const parsed = parseBrandKitPackage(text);
        if (!parsed) {
            message.error("品牌包格式无效");
            return;
        }
        await saveCustomBrandKit(parsed);
        message.success(`已导入「${parsed.name}」`);
    };

    return (
        <div className="thin-scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto p-3.5">
            <div className="mb-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-medium" style={{ color: p.rowLabel }}>
                    <Palette className="size-3.5" />
                    <span>品牌套件</span>
                    <span className="opacity-55">{kits.length}</span>
                </div>
                <div className="flex items-center gap-1.5">
                    <Button size="small" autoInsertSpace={false} icon={<Upload className="size-3.5" />} onClick={() => fileInputRef.current?.click()}>
                        导入
                    </Button>
                    <Button size="small" autoInsertSpace={false} type="primary" icon={<Plus className="size-3.5" />} onClick={() => openEditor()}>
                        新建
                    </Button>
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept=".json"
                        className="hidden"
                        onChange={(e) => {
                            void handleImportFile(e.target.files?.[0]);
                            e.target.value = "";
                        }}
                    />
                </div>
            </div>

            <div className="grid gap-2.5">
                {kits.map((kit) => {
                    const isActive = activeId === kit.id;
                    const swatches = [kit.colors.primary, kit.colors.secondary, kit.colors.accent, kit.colors.background, kit.colors.text];
                    return (
                        <div
                            key={kit.id}
                            className="group overflow-hidden rounded-xl border transition"
                            style={{
                                borderColor: isActive ? (p.isDark ? "rgba(255,255,255,0.45)" : "#171717") : p.divider,
                                backgroundColor: p.trackBg,
                            }}
                        >
                            {/* 顶部色板预览条 */}
                            <div className="flex h-3 w-full">
                                {swatches.map((hex, i) => (
                                    <div key={`${hex}-${i}`} className="h-full flex-1" style={{ backgroundColor: hex }} />
                                ))}
                            </div>

                            <div className="space-y-2 p-3">
                                <div className="flex items-start justify-between gap-2">
                                    <div className="min-w-0">
                                        <div className="flex items-center gap-1.5">
                                            <span className="truncate text-[13px] font-semibold" style={{ color: p.text }}>
                                                {kit.name}
                                            </span>
                                            {isActive ? (
                                                <span
                                                    className="inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                                                    style={{ backgroundColor: p.isDark ? "rgba(16,185,129,0.16)" : "rgba(16,185,129,0.12)", color: "#10b981" }}
                                                >
                                                    <Check className="size-2.5" />
                                                    生效
                                                </span>
                                            ) : null}
                                        </div>
                                        <div className="mt-0.5 text-[11px]" style={{ color: p.muted }}>
                                            {kit.category}
                                        </div>
                                    </div>
                                    <Button
                                        size="small"
                                        autoInsertSpace={false}
                                        type={isActive ? "default" : "primary"}
                                        onClick={() => void handleToggleActive(kit)}
                                    >
                                        {isActive ? "停用" : "应用"}
                                    </Button>
                                </div>

                                {kit.tone.length ? (
                                    <div className="flex flex-wrap gap-1">
                                        {kit.tone.slice(0, 4).map((tag) => (
                                            <span
                                                key={tag}
                                                className="rounded-md border px-1.5 py-0.5 text-[10px]"
                                                style={{ borderColor: p.divider, color: p.rowLabel }}
                                            >
                                                {tag}
                                            </span>
                                        ))}
                                    </div>
                                ) : null}

                                <div className="flex items-center justify-between pt-0.5">
                                    <div className="flex items-center gap-1">
                                        {swatches.slice(0, 4).map((hex, idx) => (
                                            <span
                                                key={`${kit.id}-dot-${idx}`}
                                                className="size-3 rounded-full border"
                                                title={hex}
                                                style={{ backgroundColor: hex, borderColor: p.divider }}
                                            />
                                        ))}
                                    </div>
                                    <div className="flex items-center gap-1 opacity-80 transition group-hover:opacity-100">
                                        <Button size="small" type="text" onClick={() => openEditor(kit)}>
                                            {kit.builtin ? "复制编辑" : "编辑"}
                                        </Button>
                                        <Button size="small" type="text" icon={<Download className="size-3" />} onClick={() => handleExport(kit)} />
                                        {!kit.builtin ? (
                                            <Popconfirm
                                                title="删除此品牌套件？"
                                                okText="删除"
                                                cancelText="取消"
                                                onConfirm={() => void deleteCustomBrandKit(kit.id)}
                                            >
                                                <Button size="small" type="text" danger icon={<Trash2 className="size-3" />} />
                                            </Popconfirm>
                                        ) : null}
                                    </div>
                                </div>
                            </div>
                        </div>
                    );
                })}
            </div>

            <Modal
                title={draft.id && !draft.builtin ? "编辑品牌套件" : "新建品牌套件"}
                open={editorOpen}
                onCancel={() => setEditorOpen(false)}
                onOk={() => void handleSave()}
                okText="保存"
                cancelText="取消"
                width={500}
                centered
                destroyOnHidden
            >
                <div className="space-y-3 pt-2">
                    <div className="grid grid-cols-2 gap-2.5">
                        <Input
                            placeholder="品牌名称"
                            value={draft.name}
                            onChange={(e) => setDraft((cur) => ({ ...cur, name: e.target.value }))}
                        />
                        <Input
                            placeholder="分类（如 电商 / 餐饮）"
                            value={draft.category}
                            onChange={(e) => setDraft((cur) => ({ ...cur, category: e.target.value }))}
                        />
                    </div>
                    <div className="grid grid-cols-5 gap-2">
                        {(
                            [
                                ["primary", "主色"],
                                ["secondary", "辅色"],
                                ["accent", "点缀"],
                                ["background", "背景"],
                                ["text", "文字"],
                            ] as const
                        ).map(([key, label]) => (
                            <label key={key} className="flex flex-col items-center gap-1 rounded-lg border p-2 text-[11px]" style={{ borderColor: p.divider }}>
                                <input
                                    type="color"
                                    value={draft.colors[key]}
                                    onChange={(e) => setDraft((cur) => ({ ...cur, colors: { ...cur.colors, [key]: e.target.value } }))}
                                    className="h-6 w-full cursor-pointer rounded border-0 bg-transparent p-0"
                                />
                                <span style={{ color: p.muted }}>{label}</span>
                            </label>
                        ))}
                    </div>
                    <div className="grid grid-cols-2 gap-2.5">
                        <Input
                            placeholder="标题字体气质"
                            value={draft.typography.display}
                            onChange={(e) => setDraft((cur) => ({ ...cur, typography: { ...cur.typography, display: e.target.value } }))}
                        />
                        <Input
                            placeholder="正文字体气质"
                            value={draft.typography.body}
                            onChange={(e) => setDraft((cur) => ({ ...cur, typography: { ...cur.typography, body: e.target.value } }))}
                        />
                    </div>
                    <Input placeholder="视觉气质词（顿号分隔）" value={toneText} onChange={(e) => setToneText(e.target.value)} />
                    <Input placeholder="禁用元素（顿号分隔）" value={avoidText} onChange={(e) => setAvoidText(e.target.value)} />
                    <Input.TextArea
                        rows={3}
                        placeholder="材质、光影与构图规范"
                        value={draft.rules}
                        onChange={(e) => setDraft((cur) => ({ ...cur, rules: e.target.value }))}
                    />
                </div>
            </Modal>
        </div>
    );
}
