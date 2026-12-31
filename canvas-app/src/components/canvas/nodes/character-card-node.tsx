import { useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Input, Modal, Tooltip } from "antd";
import {
    Expand,
    FolderOpen,
    Image as ImageIcon,
    LoaderCircle,
    Mic,
    Package,
    Plus,
    Sparkles,
    Square,
    Star,
    Trash2,
    Upload,
    User,
    Volume2,
    X,
} from "lucide-react";
import { nanoid } from "nanoid";

import { CreditSymbol } from "@/constant/credits";
import { getImageModelResolutionOptions } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { SettingsSection, SettingsSegmented, useSettingsPalette } from "@/components/settings-panel-primitives";
import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { buildCharacterSlotPrompt, getSlotDef, getSlotDefs, ROLE_OPTIONS } from "@/lib/canvas/character-card-slots";
import { canvasThemes } from "@/lib/canvas-theme";
import { thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import { readSmartToolPrefs, sanitizeResolutionPref, writeSmartToolPrefs } from "@/lib/tools/smart-tools-prefs";
import { estimatePoints, fetchPriceRules, type PriceRule } from "@/services/api/credits";
import { requestEdit, requestGeneration } from "@/services/api/image";
import { storeServerImage, uploadImage } from "@/services/image-storage";
import { effectiveImageResolution, type AiConfig } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import type { CanvasCharacterImageSlot, CanvasCharacterProfile, CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";

type CharacterImageItem = CanvasCharacterProfile["images"][number];

/** 将老版无 slot 字段的数组映射为稳定三槽，修复 splice 删除导致的槽位错位 Bug。 */
function readSlots(
    images: CanvasCharacterProfile["images"] | undefined,
    roleType: CanvasCharacterProfile["roleType"] = "character",
): Record<CanvasCharacterImageSlot, CharacterImageItem | undefined> {
    const slotDefs = getSlotDefs(roleType);
    const out: Record<CanvasCharacterImageSlot, CharacterImageItem | undefined> = {
        hero: undefined,
        turnaround: undefined,
        detail: undefined,
    };
    const list = Array.isArray(images) ? images.filter(Boolean) : [];
    const unassigned: CharacterImageItem[] = [];
    for (const item of list) {
        if (item.slot && item.slot in out && !out[item.slot]) out[item.slot] = item;
        else unassigned.push(item);
    }
    for (const def of slotDefs) {
        if (!out[def.slot] && unassigned.length) {
            out[def.slot] = { ...unassigned.shift()!, slot: def.slot, label: def.label };
        }
    }
    return out;
}

/** 按固定槽位顺序序列化回 images[]，确保 hero 始终在首位供旧消费者兼容读取。 */
function serializeSlots(
    slots: Record<CanvasCharacterImageSlot, CharacterImageItem | undefined>,
    roleType: CanvasCharacterProfile["roleType"] = "character",
): CharacterImageItem[] {
    const result: CharacterImageItem[] = [];
    for (const def of getSlotDefs(roleType)) {
        const item = slots[def.slot];
        if (item) result.push({ ...item, slot: def.slot, label: def.label });
    }
    return result;
}

export function CharacterCardNodeContent({
    node,
    config,
    onMissingConfig,
    onConfigChange,
    onTitleChange,
    onPickImageSlot,
    onPreviewImages,
}: {
    node: CanvasNodeData;
    config?: AiConfig;
    onMissingConfig?: () => void;
    onConfigChange: (nodeId: string, patch: Partial<CanvasNodeMetadata>) => void;
    onTitleChange: (nodeId: string, title: string) => void;
    onPickImageSlot: (nodeId: string, slotIdx: number) => void;
    onPreviewImages?: (items: Array<{ src: string; alt?: string }>, current: number) => void;
}) {
    const { message } = App.useApp();
    const p = useSettingsPalette();
    const colorTheme = useThemeStore((state) => state.theme);
    const isDark = colorTheme === "dark";
    const theme = canvasThemes[colorTheme];

    const [editorOpen, setEditorOpen] = useState(false);
    const [activeSlot, setActiveSlot] = useState<CanvasCharacterImageSlot>("hero");
    const [uploadingSlot, setUploadingSlot] = useState<CanvasCharacterImageSlot | null>(null);
    const [generatingSlot, setGeneratingSlot] = useState<CanvasCharacterImageSlot | null>(null);
    const [genModel, setGenModel] = useState<string>(() => readSmartToolPrefs("characterCard").model || config?.imageModel || config?.model || "");
    const [genResolution, setGenResolution] = useState<string>(() => sanitizeResolutionPref(readSmartToolPrefs("characterCard").resolution) || "auto");
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);
    const [dragOverTarget, setDragOverTarget] = useState<string | null>(null);
    const [tagDraft, setTagDraft] = useState("");
    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled !== false);
    const creditsBalance = useUserStore((state) => state.user?.credits ?? 0);

    const fileInputRef = useRef<HTMLInputElement>(null);
    const audioInputRef = useRef<HTMLInputElement>(null);
    const pendingSlotRef = useRef<CanvasCharacterImageSlot>("hero");
    const genAbortRef = useRef<AbortController | null>(null);

    // 仅挂在具体交互控件上，避免整张空态卡拦掉画布拖拽事件
    const stopDrag = {
        "data-canvas-no-zoom": true,
        onMouseDown: (e: React.MouseEvent) => e.stopPropagation(),
        onPointerDown: (e: React.PointerEvent) => e.stopPropagation(),
    };

    const profile: CanvasCharacterProfile = node.metadata?.characterProfile || {
        roleType: "character",
        name: node.title || "主角设定",
        appearance: "",
        voiceNote: "",
        avoidTags: [],
        images: [],
    };

    const slotDefs = useMemo(() => getSlotDefs(profile.roleType), [profile.roleType]);
    const slots = useMemo(() => readSlots(profile.images, profile.roleType), [profile.images, profile.roleType]);
    const displaySlot: CanvasCharacterImageSlot = slots[activeSlot]?.url ? activeSlot : slots.hero?.url ? "hero" : "hero";
    const coverImg = slots[displaySlot] || slots.hero;
    const heroImg = slots.hero;

    const updateProfile = (patch: Partial<CanvasCharacterProfile>) => {
        const next: CanvasCharacterProfile = { ...profile, ...patch };
        const nextSlots = readSlots(next.images, next.roleType);
        const primary = nextSlots.hero || nextSlots.turnaround || nextSlots.detail;
        onConfigChange(node.id, {
            characterProfile: next,
            content: primary?.url || "",
            storageKey: primary?.storageKey,
        });
    };

    const setSlotImage = (slot: CanvasCharacterImageSlot, item: CharacterImageItem | undefined) => {
        const nextSlots = { ...slots, [slot]: item ? { ...item, slot } : undefined };
        updateProfile({ images: serializeSlots(nextSlots, profile.roleType) });
    };

    const promoteToHero = (slot: CanvasCharacterImageSlot) => {
        if (slot === "hero" || !slots[slot]) return;
        const nextSlots = { ...slots, hero: slots[slot], [slot]: slots.hero };
        updateProfile({ images: serializeSlots(nextSlots, profile.roleType) });
        setActiveSlot("hero");
        message.success("已设为主图");
    };

    const uploadFileToSlot = async (file: File, slot: CanvasCharacterImageSlot) => {
        setUploadingSlot(slot);
        try {
            const uploaded = await uploadImage(file);
            const def = getSlotDef(profile.roleType, slot);
            setSlotImage(slot, {
                id: `char-img-${nanoid(8)}`,
                url: uploaded.url,
                storageKey: uploaded.storageKey,
                label: def.label,
                slot,
            });
            setActiveSlot(slot);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "上传失败");
        } finally {
            setUploadingSlot(null);
        }
    };

    const triggerLocalUpload = (slot: CanvasCharacterImageSlot) => {
        pendingSlotRef.current = slot;
        fileInputRef.current?.click();
    };

    const handleFileSelected = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        await uploadFileToSlot(file, pendingSlotRef.current);
    };

    const handleDropOnCard = async (event: React.DragEvent, explicitSlot?: CanvasCharacterImageSlot) => {
        event.preventDefault();
        event.stopPropagation();
        setDragOverTarget(null);
        const file = Array.from(event.dataTransfer.files || []).find((f) => f.type.startsWith("image/"));
        if (!file) return;
        const targetSlot: CanvasCharacterImageSlot =
            explicitSlot || (!slots.hero ? "hero" : !slots.turnaround ? "turnaround" : !slots.detail ? "detail" : "hero");
        await uploadFileToSlot(file, targetSlot);
    };

    const handleAudioSelected = (event: React.ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
            if (typeof reader.result === "string") {
                updateProfile({ voiceUrl: reader.result, voiceName: file.name });
                message.success("已绑定参考音");
            }
        };
        reader.readAsDataURL(file);
    };

    const handleCancelGeneration = () => {
        genAbortRef.current?.abort();
        genAbortRef.current = null;
        setGeneratingSlot(null);
        message.info("已取消生成");
    };

    const handleGenModelChange = (next: string) => {
        setGenModel(next);
        writeSmartToolPrefs("characterCard", { model: next });
    };

    const handleGenResolutionChange = (next: string) => {
        setGenResolution(next);
        writeSmartToolPrefs("characterCard", { resolution: next });
    };

    useEffect(() => {
        if (!editorOpen) return;
        const prefs = readSmartToolPrefs("characterCard");
        setGenResolution(sanitizeResolutionPref(prefs.resolution) || "auto");
        setGenModel(prefs.model || config?.imageModel || config?.model || "");
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [editorOpen]);

    useEffect(() => {
        if (!editorOpen || !creditsEnabled) return;
        let cancelled = false;
        void fetchPriceRules()
            .then((rules) => {
                if (!cancelled) setPriceRules(rules);
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [creditsEnabled, editorOpen]);

    const effectiveGenModel = genModel || config?.imageModel || config?.model || "";
    const resolutionItems = useMemo(() => (config ? getImageModelResolutionOptions(config, effectiveGenModel) : []), [config, effectiveGenModel]);
    const activeGenResolution = config ? effectiveImageResolution(config, effectiveGenModel, genResolution) : (genResolution === "8k" ? "4k" : genResolution);
    const estimatedPoints = useMemo(() => {
        if (!creditsEnabled || !priceRules.length || !effectiveGenModel) return null;
        return estimatePoints(priceRules, effectiveGenModel, activeGenResolution || "auto");
    }, [creditsEnabled, effectiveGenModel, priceRules, activeGenResolution]);
    const creditsInsufficient = estimatedPoints != null && estimatedPoints > 0 && creditsBalance < estimatedPoints;

    const openEditorModal = (slot?: CanvasCharacterImageSlot) => {
        if (slot) setActiveSlot(slot);
        setEditorOpen(true);
    };

    const handleGenerateSlot = async (targetSlot: CanvasCharacterImageSlot) => {
        if (!config) {
            onMissingConfig?.();
            return;
        }
        const effectiveModel = effectiveGenModel;
        if (!effectiveModel) {
            onMissingConfig?.();
            return;
        }
        if (creditsInsufficient) {
            message.warning(`积分不足：本次需 ${estimatedPoints} 积分，可用 ${creditsBalance}`);
            return;
        }
        if (!profile.appearance?.trim() && !heroImg?.url && !profile.name?.trim()) {
            message.warning("请先填写角色名称或外貌特征");
            return;
        }
        genAbortRef.current?.abort();
        const controller = new AbortController();
        genAbortRef.current = controller;
        setGeneratingSlot(targetSlot);
        try {
            const def = getSlotDef(profile.roleType, targetSlot);
            const genCfg: AiConfig = {
                ...config,
                model: effectiveModel,
                imageModel: effectiveModel,
                size: def.ratio,
                count: "1",
                ...(activeGenResolution ? { resolution: activeGenResolution } : {}),
            };
            const useRef = targetSlot !== "hero" && Boolean(heroImg?.url);
            const prompt = buildCharacterSlotPrompt(profile, targetSlot, useRef);
            const items = useRef
                ? await requestEdit(
                      genCfg,
                      prompt,
                      [{ id: heroImg!.id, name: "hero.png", type: "image/png", dataUrl: heroImg!.url, storageKey: heroImg!.storageKey }],
                      undefined,
                      { signal: controller.signal },
                  )
                : await requestGeneration(genCfg, prompt, { signal: controller.signal });
            if (controller.signal.aborted) return;
            const first = items[0];
            if (!first) throw new Error("未返回生成图片");
            const uploaded = await (first.serverPersisted ? storeServerImage(first.serverPersisted) : uploadImage(first.dataUrl, { compress: false }));
            if (controller.signal.aborted) return;
            setSlotImage(targetSlot, {
                id: `char-img-${nanoid(8)}`,
                url: uploaded.url,
                storageKey: uploaded.storageKey,
                label: def.label,
                slot: targetSlot,
            });
            setActiveSlot(targetSlot);
            message.success(`已生成${def.genLabel}`);
        } catch (err) {
            if (controller.signal.aborted || (err instanceof Error && /abort|cancel/i.test(err.name + " " + err.message))) {
                return;
            }
            message.error(err instanceof Error ? err.message : "生成失败");
        } finally {
            if (genAbortRef.current === controller) {
                genAbortRef.current = null;
                setGeneratingSlot(null);
            }
        }
    };

    const previewItems = useMemo(
        () =>
            slotDefs
                .map((d) => slots[d.slot])
                .filter((item): item is CharacterImageItem => Boolean(item?.url))
                .map((item) => ({ src: item.url, alt: item.label })),
        [slotDefs, slots],
    );

    const openGlobalPreview = (slot: CanvasCharacterImageSlot) => {
        const target = slots[slot];
        if (!target?.url) return;
        const idx = previewItems.findIndex((i) => i.src === target.url);
        onPreviewImages?.(previewItems, idx >= 0 ? idx : 0);
    };

    const addAvoidTag = () => {
        const clean = tagDraft.trim();
        if (!clean) return;
        const cur = profile.avoidTags || [];
        if (!cur.includes(clean)) updateProfile({ avoidTags: [...cur, clean] });
        setTagDraft("");
    };

    const roleMeta = ROLE_OPTIONS.find((r) => r.value === profile.roleType) || ROLE_OPTIONS[0];
    const filledCount = slotDefs.filter((d) => Boolean(slots[d.slot]?.url)).length;
    const isCardDrop = dragOverTarget === "card";
    const panelBg = isDark ? "rgba(255,255,255,0.042)" : "#f6f7f9";
    const inputBg = isDark ? "rgba(0,0,0,0.26)" : "#ffffff";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#eceef2";

    return (
        <>
            {/* 隐藏文件选择 */}
            <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={(e) => void handleFileSelected(e)} />
            <input ref={audioInputRef} type="file" accept="audio/*" className="hidden" onChange={handleAudioSelected} />

            {/* ── 画布态：全出血高级定妆封面卡 ── */}
            <div
                className="group relative flex h-full w-full flex-col overflow-hidden rounded-[inherit] transition"
                style={{
                    background: isDark ? "#131316" : "#f5f5f7",
                    color: theme.node.text,
                    outline: isCardDrop ? "2px dashed #3b82f6" : undefined,
                    outlineOffset: -3,
                }}
                onDragOver={(e) => {
                    if (e.dataTransfer.types.includes("Files")) {
                        e.preventDefault();
                        e.stopPropagation();
                        setDragOverTarget("card");
                    }
                }}
                onDragLeave={() => setDragOverTarget(null)}
                onDrop={(e) => void handleDropOnCard(e)}
                onDoubleClick={(e) => {
                    e.stopPropagation();
                    openEditorModal();
                }}
            >
                {/* 顶部浮标（仅左侧类型 + 右侧编辑；存资产已统一移至上方快捷工具栏） */}
                <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center justify-between gap-2 p-2.5">
                    <div
                        className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold backdrop-blur-md"
                        style={{
                            backgroundColor: coverImg?.url ? "rgba(12,12,16,0.62)" : isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)",
                            border: coverImg?.url ? "1px solid rgba(255,255,255,0.16)" : `1px solid ${p.divider}`,
                            color: coverImg?.url ? "#ffffff" : theme.node.muted,
                        }}
                    >
                        <span>{roleMeta.label}</span>
                        {filledCount > 0 ? <span className="opacity-70">· {filledCount}/3</span> : null}
                        {profile.voiceUrl ? <Volume2 className="ml-0.5 size-3 text-emerald-400" /> : null}
                    </div>

                    <div className="pointer-events-auto flex items-center gap-1">
                        <button
                            {...stopDrag}
                            type="button"
                            onClick={() => openEditorModal()}
                            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[10.5px] font-medium backdrop-blur-md transition hover:opacity-100"
                            style={{
                                backgroundColor: coverImg?.url ? "rgba(12,12,16,0.62)" : isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)",
                                border: coverImg?.url ? "1px solid rgba(255,255,255,0.16)" : `1px solid ${p.divider}`,
                                color: coverImg?.url ? "#ffffff" : theme.node.text,
                            }}
                        >
                            <Expand className="size-3" />
                            <span>编辑</span>
                        </button>
                    </div>
                </div>

                {/* 背景全出血定妆主图（object-top 不切头） */}
                {coverImg?.url ? (
                    <>
                        <img
                            src={thumbnailUrl(coverImg.url, coverImg.storageKey)}
                            alt={profile.name}
                            draggable={false}
                            className="absolute inset-0 size-full object-cover object-top transition duration-300 group-hover:scale-[1.015]"
                        />
                        {/* 底部渐变蒙版 + 标题 + 3 枚真圆角副图缩略切换条 */}
                        <div
                            className="relative z-10 mt-auto flex flex-col gap-2.5 p-3.5 pt-16"
                            style={{
                                background: "linear-gradient(to top, rgba(10,10,12,0.92) 0%, rgba(10,10,12,0.6) 56%, rgba(10,10,12,0) 100%)",
                            }}
                        >
                            <div className="min-w-0">
                                <input
                                    {...stopDrag}
                                    type="text"
                                    value={profile.name}
                                    onChange={(e) => {
                                        const name = e.target.value;
                                        updateProfile({ name });
                                        onTitleChange(node.id, name || "主体角色卡");
                                    }}
                                    placeholder="角色名称"
                                    className="w-full bg-transparent text-[16px] font-semibold leading-tight tracking-tight text-white outline-none placeholder:text-white/45"
                                />
                                {profile.appearance?.trim() ? (
                                    <div className="mt-0.5 line-clamp-1 text-[11px] text-white/70">{profile.appearance}</div>
                                ) : null}
                            </div>

                            <div className="grid grid-cols-3 gap-2">
                                {slotDefs.map((def) => {
                                    const img = slots[def.slot];
                                    const selected = displaySlot === def.slot && Boolean(img?.url);
                                    const busy = uploadingSlot === def.slot || generatingSlot === def.slot;
                                    return (
                                        <button
                                            {...stopDrag}
                                            key={def.slot}
                                            type="button"
                                            onClick={() => {
                                                if (img?.url) setActiveSlot(def.slot);
                                                else openEditorModal(def.slot);
                                            }}
                                            className="relative flex h-11 cursor-pointer items-center justify-center transition hover:opacity-100"
                                            style={{
                                                borderRadius: 10,
                                                overflow: "hidden",
                                                clipPath: "inset(0 round 10px)",
                                                border: selected ? "1.5px solid #ffffff" : "1px solid rgba(255,255,255,0.22)",
                                                backgroundColor: img?.url ? "#e9ebef" : "rgba(255,255,255,0.12)",
                                            }}
                                        >
                                            {busy ? (
                                                <LoaderCircle className="size-3.5 animate-spin text-white" />
                                            ) : img?.url ? (
                                                <>
                                                    <img
                                                        src={thumbnailUrl(img.url, img.storageKey)}
                                                        alt={def.short}
                                                        className="size-full object-cover object-top"
                                                        style={{ borderRadius: 8 }}
                                                    />
                                                    <span
                                                        className="absolute inset-x-0 bottom-0 truncate px-1 py-px text-center text-[9.5px] font-medium"
                                                        style={{ backgroundColor: "rgba(10,10,12,0.62)", color: "#fff" }}
                                                    >
                                                        {def.short}
                                                    </span>
                                                </>
                                            ) : (
                                                <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-white/85">
                                                    <Plus className="size-2.5" />
                                                    {def.short}
                                                </span>
                                            )}
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    </>
                ) : (
                    /* 极简居中平衡空态：无大块死黑留白、无碰撞线框、无多余重复槽位 */
                    <div
                        className="flex size-full flex-col items-center justify-center gap-4 px-6 text-center"
                        style={{
                            background: isDark
                                ? "radial-gradient(circle at 50% 44%, rgba(255,255,255,0.06) 0%, rgba(19,19,22,0) 70%)"
                                : "radial-gradient(circle at 50% 44%, rgba(0,0,0,0.045) 0%, rgba(245,245,247,0) 70%)",
                            color: theme.node.muted,
                        }}
                    >
                        {uploadingSlot || generatingSlot ? (
                            <div className="flex flex-col items-center gap-2.5">
                                <LoaderCircle className="size-6 animate-spin opacity-75" />
                                <span className="text-xs font-medium">{generatingSlot ? "正在生成定妆…" : "上传中…"}</span>
                                {generatingSlot ? (
                                    <button
                                        {...stopDrag}
                                        type="button"
                                        onClick={handleCancelGeneration}
                                        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border px-3 text-[11px] font-medium transition hover:opacity-90"
                                        style={{ borderColor: theme.node.stroke, background: theme.node.fill, color: theme.node.text }}
                                    >
                                        <Square className="size-2.5 fill-current" />
                                        <span>取消</span>
                                    </button>
                                ) : null}
                            </div>
                        ) : (
                            <>
                                <div
                                    className="flex size-20 items-center justify-center rounded-full border"
                                    style={{
                                        borderColor: isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.08)",
                                        background: isDark ? "rgba(255,255,255,0.045)" : "rgba(255,255,255,0.92)",
                                        color: isDark ? "rgba(255,255,255,0.52)" : "rgba(0,0,0,0.42)",
                                    }}
                                >
                                    {profile.roleType === "scene" ? (
                                        <ImageIcon className="size-8 stroke-[1.5]" />
                                    ) : profile.roleType === "prop" ? (
                                        <Package className="size-8 stroke-[1.5]" />
                                    ) : (
                                        <User className="size-8 stroke-[1.5]" />
                                    )}
                                </div>

                                <div className="w-full max-w-[220px] space-y-1">
                                    <input
                                        {...stopDrag}
                                        type="text"
                                        value={profile.name}
                                        onChange={(e) => {
                                            const name = e.target.value;
                                            updateProfile({ name });
                                            onTitleChange(node.id, name || "主体角色卡");
                                        }}
                                        placeholder="角色名称"
                                        className="w-full bg-transparent text-center text-[17px] font-semibold tracking-tight outline-none placeholder:opacity-40"
                                        style={{ color: theme.node.text }}
                                    />
                                    <div className="text-[11px] opacity-60">拖入图片，或一键生成定妆</div>
                                </div>

                                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                                    <button
                                        {...stopDrag}
                                        type="button"
                                        onClick={() => openEditorModal("hero")}
                                        className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-4 text-xs font-medium shadow-sm transition hover:opacity-90"
                                        style={{
                                            backgroundColor: isDark ? "#fafafa" : "#171717",
                                            color: isDark ? "#171717" : "#ffffff",
                                        }}
                                    >
                                        <Sparkles className="size-3.5" />
                                        <span>AI 定妆</span>
                                    </button>
                                    <button
                                        {...stopDrag}
                                        type="button"
                                        onClick={() => triggerLocalUpload("hero")}
                                        className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition hover:opacity-90"
                                        style={{ borderColor: theme.node.stroke, backgroundColor: theme.node.fill, color: theme.node.text }}
                                    >
                                        <Upload className="size-3.5" />
                                        <span>上传</span>
                                    </button>
                                    <button
                                        {...stopDrag}
                                        type="button"
                                        onClick={() => onPickImageSlot(node.id, 0)}
                                        className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition hover:opacity-90"
                                        style={{ borderColor: theme.node.stroke, backgroundColor: theme.node.fill, color: theme.node.text }}
                                    >
                                        <FolderOpen className="size-3.5" />
                                        <span>资产</span>
                                    </button>
                                </div>
                            </>
                        )}
                    </div>
                )}
            </div>

            {/* ── 展开态：高清三视图精修台弹窗 ── */}
            <Modal
                title={null}
                open={editorOpen}
                onCancel={() => setEditorOpen(false)}
                closable={false}
                footer={null}
                width={900}
                centered
                destroyOnHidden
                transitionName=""
                maskTransitionName=""
                styles={{
                    container: { padding: 0, overflow: "hidden", borderRadius: 16 },
                    body: { padding: "16px 18px" },
                }}
            >
                <div className="flex flex-col gap-3.5" data-canvas-no-zoom>
                    {/* 顶栏 */}
                    <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2.5">
                            <span className="text-[15px] font-semibold" style={{ color: p.text }}>
                                {profile.name || "角色定妆台"}
                            </span>
                            <SettingsSegmented
                                value={profile.roleType}
                                onChange={(v) => updateProfile({ roleType: v as CanvasCharacterProfile["roleType"] })}
                                items={ROLE_OPTIONS.map((o) => ({ key: o.value, label: o.label }))}
                            />
                        </div>
                        <button
                            type="button"
                            onClick={() => setEditorOpen(false)}
                            aria-label="关闭"
                            className="flex size-7 cursor-pointer items-center justify-center rounded-lg transition-opacity hover:opacity-80"
                            style={{ color: p.muted }}
                        >
                            <X className="size-4" />
                        </button>
                    </div>

                    {/* 主体双栏（锁定视口高度内，避免竖图撑高弹窗溢出） */}
                    <div className="grid items-stretch gap-4 md:h-[min(572px,calc(100vh-124px))] md:grid-cols-[1.35fr_1fr]">
                        {/* 左：高清图舞台 + 固定三槽 */}
                        <div className="flex min-h-0 flex-col gap-2.5">
                            <div
                                className="group relative flex min-h-[280px] flex-1 items-center justify-center overflow-hidden rounded-[12px] p-2.5"
                                style={{
                                    border: dragOverTarget === `slot-${activeSlot}` ? "1.5px dashed #3b82f6" : `1px solid ${p.divider}`,
                                    backgroundColor: p.isDark ? "#0d0d0f" : "#f4f4f6",
                                }}
                                onDragOver={(e) => {
                                    if (e.dataTransfer.types.includes("Files")) {
                                        e.preventDefault();
                                        setDragOverTarget(`slot-${activeSlot}`);
                                    }
                                }}
                                onDragLeave={() => setDragOverTarget(null)}
                                onDrop={(e) => void handleDropOnCard(e, activeSlot)}
                            >
                                {generatingSlot === activeSlot || uploadingSlot === activeSlot ? (
                                    <div className="flex flex-col items-center gap-2.5 text-xs" style={{ color: p.muted }}>
                                        <LoaderCircle className="size-6 animate-spin" />
                                        <span>{generatingSlot ? `正在生成${getSlotDef(profile.roleType, activeSlot).genLabel}…` : "上传中…"}</span>
                                        {generatingSlot ? (
                                            <Button size="small" autoInsertSpace={false} icon={<Square className="size-2.5 fill-current" />} onClick={handleCancelGeneration}>
                                                取消生成
                                            </Button>
                                        ) : null}
                                    </div>
                                ) : slots[activeSlot]?.url ? (
                                    <>
                                        {/* flex 居中 + h-auto w-auto 确保 <img> 盒尺寸严格贴合图片比例，圆角 100% 生效 */}
                                        <div className="flex size-full items-center justify-center overflow-hidden">
                                            <img
                                                src={thumbnailUrl(slots[activeSlot]!.url, slots[activeSlot]!.storageKey)}
                                                alt=""
                                                onClick={() => openGlobalPreview(activeSlot)}
                                                className="h-auto max-h-full w-auto max-w-full cursor-zoom-in object-contain"
                                                style={{
                                                    borderRadius: 10,
                                                    clipPath: "inset(0 round 10px)",
                                                }}
                                            />
                                        </div>
                                        {/* 右上角槽位操作 */}
                                        <div className="absolute right-2.5 top-2.5 flex items-center gap-1.5">
                                            {activeSlot !== "hero" ? (
                                                <button
                                                    type="button"
                                                    onClick={() => promoteToHero(activeSlot)}
                                                    className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-medium backdrop-blur-md transition hover:opacity-95"
                                                    style={{
                                                        backgroundColor: "rgba(15,15,18,0.76)",
                                                        border: "1px solid rgba(255,255,255,0.18)",
                                                        color: "#ffffff",
                                                    }}
                                                >
                                                    <Star className="size-3" />
                                                    <span>设为主图</span>
                                                </button>
                                            ) : null}
                                            <button
                                                type="button"
                                                onClick={() => setSlotImage(activeSlot, undefined)}
                                                aria-label="删除"
                                                className="grid size-6 cursor-pointer place-items-center rounded-full backdrop-blur-md transition hover:opacity-95"
                                                style={{
                                                    backgroundColor: "rgba(220,38,38,0.88)",
                                                    border: "1px solid rgba(255,255,255,0.18)",
                                                    color: "#ffffff",
                                                }}
                                            >
                                                <Trash2 className="size-3" />
                                            </button>
                                        </div>
                                    </>
                                ) : (
                                    <div className="flex flex-col items-center gap-2.5" style={{ color: p.muted }}>
                                        <User className="size-7 opacity-40" />
                                        <div className="flex items-center gap-2">
                                            <Button size="small" autoInsertSpace={false} icon={<Upload className="size-3" />} onClick={() => triggerLocalUpload(activeSlot)}>
                                                上传图片
                                            </Button>
                                            <Button
                                                size="small"
                                                autoInsertSpace={false}
                                                icon={<FolderOpen className="size-3" />}
                                                onClick={() => onPickImageSlot(node.id, getSlotDef(profile.roleType, activeSlot).idx)}
                                            >
                                                资产库
                                            </Button>
                                        </div>
                                    </div>
                                )}
                                <span
                                    className="pointer-events-none absolute left-2.5 top-2.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium backdrop-blur-md"
                                    style={{ backgroundColor: "rgba(15,15,18,0.72)", color: "#fff" }}
                                >
                                    {getSlotDef(profile.roleType, activeSlot).label}
                                </span>
                            </div>

                            {/* 固定三槽切换（永不错位） */}
                            <div className="grid grid-cols-3 gap-2">
                                {slotDefs.map((def) => {
                                    const img = slots[def.slot];
                                    const selected = activeSlot === def.slot;
                                    return (
                                        <button
                                            key={def.slot}
                                            type="button"
                                            onClick={() => setActiveSlot(def.slot)}
                                            className="relative flex h-16 cursor-pointer items-center justify-center border transition"
                                            style={{
                                                borderRadius: 10,
                                                overflow: "hidden",
                                                clipPath: "inset(0 round 10px)",
                                                borderColor: selected ? (p.isDark ? "rgba(255,255,255,0.55)" : "#171717") : p.divider,
                                                backgroundColor: p.trackBg,
                                            }}
                                        >
                                            {img?.url ? (
                                                <img
                                                    src={thumbnailUrl(img.url, img.storageKey)}
                                                    alt={def.label}
                                                    className="size-full object-cover object-top"
                                                    style={{ borderRadius: 9 }}
                                                />
                                            ) : (
                                                <span className="text-[11px]" style={{ color: p.muted }}>
                                                    {def.short}
                                                </span>
                                            )}
                                            {img?.url ? (
                                                <span
                                                    className="absolute bottom-0 inset-x-0 px-1 py-0.5 text-center text-[10px] font-medium"
                                                    style={{ backgroundColor: "rgba(0,0,0,0.6)", color: "#fff" }}
                                                >
                                                    {def.label}
                                                </span>
                                            ) : null}
                                        </button>
                                    );
                                })}
                            </div>
                        </div>

                        {/* 右：角色档案 + 参考音色（无框微面）+ 模型 / 分辨率（平铺对齐快捷工具规范） */}
                        <div className="flex min-h-0 flex-col gap-2.5 md:overflow-y-auto md:pr-0.5">
                            <SettingsSection title="名称">
                                <Input
                                    value={profile.name}
                                    placeholder="如：林夏 / 赛博猫娘"
                                    onChange={(e) => {
                                        const name = e.target.value;
                                        updateProfile({ name });
                                        onTitleChange(node.id, name || "主体角色卡");
                                    }}
                                />
                            </SettingsSection>

                            <SettingsSection title={profile.roleType === "scene" ? "环境与光影特征" : profile.roleType === "prop" ? "造型与材质特征" : "外观与服饰特征"}>
                                <Input.TextArea
                                    rows={2}
                                    value={profile.appearance}
                                    placeholder={
                                        profile.roleType === "scene"
                                            ? "空间结构、建筑风格、时间光线与环境氛围…"
                                            : profile.roleType === "prop"
                                              ? "材质纹理、造型比例、配色与使用痕迹…"
                                              : "年龄气质、五官发型、服装配色与材质…"
                                    }
                                    onChange={(e) => updateProfile({ appearance: e.target.value })}
                                    style={{ resize: "none" }}
                                />
                            </SettingsSection>

                            <SettingsSection title="禁用词">
                                <div className="flex items-center gap-1.5">
                                    <Input
                                        size="small"
                                        placeholder="输入后回车添加，如：不要眼镜"
                                        value={tagDraft}
                                        onChange={(e) => setTagDraft(e.target.value)}
                                        onPressEnter={addAvoidTag}
                                    />
                                    <Button size="small" autoInsertSpace={false} onClick={addAvoidTag}>
                                        添加
                                    </Button>
                                </div>
                                {(profile.avoidTags || []).length > 0 ? (
                                    <div className="flex flex-wrap gap-1 pt-1">
                                        {(profile.avoidTags || []).map((tag) => (
                                            <span
                                                key={tag}
                                                className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px]"
                                                style={{ backgroundColor: subtleBtnBg, color: p.text }}
                                            >
                                                {tag}
                                                <button
                                                    type="button"
                                                    className="cursor-pointer opacity-60 hover:opacity-100"
                                                    onClick={() => updateProfile({ avoidTags: (profile.avoidTags || []).filter((t) => t !== tag) })}
                                                >
                                                    ×
                                                </button>
                                            </span>
                                        ))}
                                    </div>
                                ) : null}
                            </SettingsSection>

                            {/* 参考音色：仅「角色」类型显示 */}
                            {profile.roleType === "character" ? (
                            <div className="space-y-2 rounded-[12px] p-3" style={{ background: panelBg }}>
                                <div className="flex items-center justify-between">
                                    <span className="inline-flex items-center gap-1.5 text-xs font-medium" style={{ color: p.muted }}>
                                        <Mic className="size-3.5" />
                                        <span>参考音色</span>
                                    </span>
                                    <div className="flex items-center gap-1">
                                        <button
                                            type="button"
                                            onClick={() => audioInputRef.current?.click()}
                                            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[7px] px-2 text-[11px] font-medium transition hover:opacity-85"
                                            style={{ backgroundColor: subtleBtnBg, color: p.text }}
                                        >
                                            <Upload className="size-3" />
                                            <span>{profile.voiceUrl ? "更换" : "上传"}</span>
                                        </button>
                                        {profile.voiceUrl ? (
                                            <button
                                                type="button"
                                                aria-label="删除参考音"
                                                onClick={() => updateProfile({ voiceUrl: undefined, voiceName: undefined })}
                                                className="grid size-6 cursor-pointer place-items-center rounded-[7px] text-[#ef4444] transition hover:opacity-80"
                                                style={{ backgroundColor: isDark ? "rgba(239,68,68,0.14)" : "rgba(239,68,68,0.1)" }}
                                            >
                                                <Trash2 className="size-3" />
                                            </button>
                                        ) : null}
                                    </div>
                                </div>
                                {profile.voiceUrl ? (
                                    <audio
                                        controls
                                        src={profile.voiceUrl}
                                        className="h-8 w-full"
                                        style={{ colorScheme: isDark ? "dark" : "light" }}
                                    />
                                ) : null}
                                <input
                                    type="text"
                                    value={profile.voiceNote || ""}
                                    onChange={(e) => updateProfile({ voiceNote: e.target.value })}
                                    placeholder="音色备注（如：温柔低沉女声）"
                                    className="h-8 w-full rounded-[8px] border border-transparent px-2.5 text-xs outline-none transition placeholder:opacity-55 focus:border-neutral-400/60 dark:focus:border-neutral-500"
                                    style={{ backgroundColor: inputBg, color: p.text }}
                                />
                            </div>
                            ) : null}

                            {/* 模型与分辨率：去掉外层灰卡与边框，与「局部修改」「多视角」完全一致直接平铺 */}
                            <div className="mt-auto flex flex-col gap-2.5 pt-0.5">
                                {resolutionItems && resolutionItems.length > 0 ? (
                                    <SettingsSection title="分辨率">
                                        <SlidingTabs
                                            size="sm"
                                            fullWidth
                                            value={activeGenResolution}
                                            onChange={handleGenResolutionChange}
                                            items={resolutionItems.map((item) => ({ key: item.value, label: item.label }))}
                                        />
                                    </SettingsSection>
                                ) : null}
                                {config ? (
                                    <SettingsSection title="选择模型">
                                        <ModelPicker
                                            modelScope="builtin"
                                            config={config}
                                            value={effectiveGenModel}
                                            onChange={handleGenModelChange}
                                            capability="image"
                                            onMissingConfig={onMissingConfig}
                                            fullWidth
                                        />
                                    </SettingsSection>
                                ) : null}
                                <div className="flex items-center justify-end gap-3 pt-1">
                                    {estimatedPoints != null ? (
                                        <Tooltip
                                            placement="top"
                                            title={
                                                creditsInsufficient
                                                    ? `积分不足：本次需 ${estimatedPoints} 积分，可用 ${creditsBalance}`
                                                    : estimatedPoints === 0
                                                      ? "本次免费"
                                                      : `本次预计消耗 ${estimatedPoints} 积分`
                                            }
                                        >
                                            <span
                                                className={`inline-flex items-center gap-1 text-xs font-medium tabular-nums ${
                                                    creditsInsufficient ? "text-[#dc2626]" : estimatedPoints === 0 ? "opacity-55" : "opacity-75"
                                                }`}
                                            >
                                                <CreditSymbol className="text-[12px] leading-none" />
                                                <span>{estimatedPoints}</span>
                                                {creditsInsufficient ? <span className="text-[11px]">积分不足</span> : null}
                                            </span>
                                        </Tooltip>
                                    ) : null}
                                    {generatingSlot ? (
                                        <Button
                                            danger
                                            autoInsertSpace={false}
                                            icon={<Square className="size-2.5 fill-current" />}
                                            onClick={handleCancelGeneration}
                                        >
                                            取消生成
                                        </Button>
                                    ) : (
                                        <Button
                                            type="primary"
                                            autoInsertSpace={false}
                                            disabled={creditsInsufficient}
                                            icon={<Sparkles className="size-3.5" />}
                                            onClick={() => void handleGenerateSlot(activeSlot)}
                                        >
                                            生成{getSlotDef(profile.roleType, activeSlot).genLabel}
                                        </Button>
                                    )}
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </Modal>
        </>
    );
}
