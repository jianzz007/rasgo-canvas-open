import { App, Button, Drawer, Input, Modal, Segmented, Select, Switch } from "antd";
import { GripVertical, ListPlus, Pencil, Search, Trash2 } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { SlidingTabs, ToolbarSearchInput } from "@/components/ui/sliding-tabs";
import { CountBadge, SurfaceButton } from "@/components/ui/surface-controls";
import {
    formatDurationCompact,
    formatRelativeTime,
    GatewayHealthOverviewBar,
    isDegradedHealth,
    ModelHealthMatrix,
} from "@/components/layout/model-health-matrix";
import {
    fetchModelHealthDetail,
    modelHealthKey,
    resolveGatewayEntryHealth,
    type ModelHealthDetailResponse,
} from "@/services/api/model-health";
import {
    fetchModelAccessSnapshot,
    getEffectiveModelAccessRule,
    isRuleUserRestricted,
    updateModelAccessRule,
    type ModelAccessMode,
    type ModelAccessSnapshot,
} from "@/services/api/model-access";
import { ModelVisibilityPopover } from "@/components/layout/model-visibility-popover";
import { GATEWAY_CHANNEL_ID, defaultBaseUrlForApiFormat, guessCapability, normalizeChannelModels, PROVIDER_PRESETS, useConfigStore, type ApiCallFormat, type ChannelModel, type ModelCapability, type ModelChannel } from "@/stores/use-config-store";
import { buildHiddenGatewayModels, entryKeyOf, providerKeyOf, readHiddenState, type GatewayEntryRef } from "@/services/gateway-hidden";
import { mergeGatewayRowsByRank } from "@/stores/rank-order";
import { setModelOrder, setProviderModelImageSpec, setProviderModelLabel, setProviderModelVideoSpec } from "@/services/api/provider-models";
import type { ImageModelSpec } from "@/lib/image/image-model-spec";
import type { VideoModelSpec } from "@/lib/video/video-model-spec";
import { ModelImageSpecModal, type ImageModelEditPayload } from "./model-image-spec-modal";
import { ModelVideoSpecModal, type VideoModelEditPayload } from "./model-video-spec-modal";
import { syncGatewayChannel } from "@/services/gateway-channel";
import { hydrateChannelsFromServer } from "@/services/api/provider-channels";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { fetchUsers, isAdminUser, type AuthUser } from "@/services/api/auth";
import { cn } from "@/lib/utils";
const ModelScriptEditor = lazy(() => import("./model-script-editor").then((m) => ({ default: m.ModelScriptEditor })));
import { ModelSelectModal } from "./model-select-modal";

type ScriptTarget = { name: string; capability: ModelCapability; value: string };
type VisibilityFilter = "all" | "visible" | "restricted" | "hidden";
type ModelCapFilter = "all" | ModelCapability;

type GatewayEntryRow = GatewayEntryRef & {
    label?: string;
    ref?: string;
    capability: ModelCapability;
    hidden?: boolean;
    local?: boolean;
    /** 全局名次（model-order.json）：云端行由服务端下发；本地行从 settings.modelChannel.localModelRanks 挂上。 */
    rank?: number;
    /** 管理员自定义的视频模型参数规格（providers.json）。 */
    videoSpec?: VideoModelSpec;
    /** 管理员自定义的生图模型参数规格（providers.json）。 */
    imageSpec?: ImageModelSpec;
};

function capabilityFromCaps(caps: string[] | undefined): ModelCapability {
    if (caps?.includes("image")) return "image";
    if (caps?.includes("video")) return "video";
    if (caps?.includes("audio")) return "audio";
    return "text";
}

const CAPABILITY_SECTION_ORDER: ModelCapability[] = ["image", "video", "text", "audio"];

function serverGatewayEntries(): GatewayEntryRow[] {
    const modelChannel = useSettingsStore.getState().settings?.modelChannel;
    return (modelChannel?.allModelEntries || modelChannel?.availableModelEntries || [])
        .filter((entry) => !entry.personal)
        .map((entry) => ({
            name: entry.name,
            label: entry.label,
            channel: entry.channel,
            providerId: entry.providerId,
            ref: entry.ref,
            capability: capabilityFromCaps(entry.caps),
            hidden: entry.hidden,
            ...(typeof entry.rank === "number" ? { rank: entry.rank } : {}),
            ...(entry.videoSpec ? { videoSpec: entry.videoSpec } : {}),
            ...(entry.imageSpec ? { imageSpec: entry.imageSpec } : {}),
        }));
}

function groupByCapability(entries: GatewayEntryRow[]): GatewayEntryRow[] {
    const out: GatewayEntryRow[] = [];
    for (const cap of CAPABILITY_SECTION_ORDER) out.push(...entries.filter((entry) => entry.capability === cap));
    return out;
}

function stripLineSuffix(label: string | undefined) {
    return String(label || "").replace(/（线路 \d+）$/, "").trim();
}

export function ChannelEditorDrawer({ open, channel, onSave, onClose, allowedApiFormats }: {
    open: boolean;
    channel: ModelChannel | null;
    onSave: (channel: ModelChannel, hiddenEntryKeys?: string[]) => void | Promise<void>;
    onClose: () => void;
    allowedApiFormats?: ApiCallFormat[];
}) {
    const { message, modal } = App.useApp();
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const me = useUserStore((state) => state.user);
    const canRename = isAdminUser(me);
    const canDrag = canRename;
    // 本地模型名次（键 local-comfyui::模型名）：必须响应式订阅 —— persistOrder 重载 settings 后
    // combinedEntries 才能拿到新 rank；用 getState() 读会拿旧值，列表照样回弹。
    const localModelRanks = useSettingsStore((state) => state.settings?.modelChannel.localModelRanks);

    const [draft, setDraft] = useState<ModelChannel | null>(channel);
    const [selectOpen, setSelectOpen] = useState(false);
    const [scriptTarget, setScriptTarget] = useState<ScriptTarget | null>(null);
    const [offProviders, setOffProviders] = useState<Set<string>>(new Set());
    const [offEntries, setOffEntries] = useState<Set<string>>(new Set());
    const [initialOffEntries, setInitialOffEntries] = useState<Set<string>>(new Set());
    const [carryOver, setCarryOver] = useState<string[]>([]);
    const [orderedEntries, setOrderedEntries] = useState<GatewayEntryRow[]>([]);
    const [dragCtx, setDragCtx] = useState<{ cap: ModelCapability; index: number } | null>(null);
    const dragFromRef = useRef<{ cap: ModelCapability; index: number } | null>(null);
    const [savingOrder, setSavingOrder] = useState(false);
    const [videoSpecTarget, setVideoSpecTarget] = useState<{ providerId: string; model: string; label?: string; spec?: VideoModelSpec | null } | null>(null);
    const [videoSpecSaving, setVideoSpecSaving] = useState(false);
    const [imageSpecTarget, setImageSpecTarget] = useState<{ providerId: string; model: string; label?: string; spec?: ImageModelSpec | null } | null>(null);
    const [imageSpecSaving, setImageSpecSaving] = useState(false);
    const [savingDrawer, setSavingDrawer] = useState(false);
    const [renameTarget, setRenameTarget] = useState<{ providerId: string; model: string; label: string } | null>(null);
    const [renameSaving, setRenameSaving] = useState(false);
    const [entriesRevision, setEntriesRevision] = useState(0);

    // 网关与普通渠道搜索/筛选状态
    const [gwSearch, setGwSearch] = useState("");
    const [gwFilter, setGwFilter] = useState<VisibilityFilter>("all");
    const [gwOnlyDegraded, setGwOnlyDegraded] = useState(false);
    const [healthDetail, setHealthDetail] = useState<ModelHealthDetailResponse | null>(null);
    const [healthLoading, setHealthLoading] = useState(false);
    const [accessSnapshot, setAccessSnapshot] = useState<ModelAccessSnapshot | null>(null);
    const [accessUsers, setAccessUsers] = useState<AuthUser[]>([]);
    const [accessLoading, setAccessLoading] = useState(false);
    const [savingAccessKey, setSavingAccessKey] = useState("");
    const [modelSearch, setModelSearch] = useState("");
    const [modelCapFilter, setModelCapFilter] = useState<ModelCapFilter>("all");

    const isGateway = channel?.id === GATEWAY_CHANNEL_ID;

    const apiFormatOptions = ([
        { label: "OpenAI", value: "openai" },
        { label: "Gemini", value: "gemini" },
        { label: t("config.protocols.ark"), value: "ark" },
    ] satisfies Array<{ label: string; value: ApiCallFormat }>).filter((option) => !allowedApiFormats || allowedApiFormats.includes(option.value));

    const capabilityOptions: Array<{ label: string; value: ModelCapability }> = ["image", "video", "text", "audio"].map((value) => ({
        label: t(`config.channelEditor.capabilities.${value}`),
        value: value as ModelCapability,
    }));

    const allEntries = useMemo(() => serverGatewayEntries(), [open, channel, entriesRevision]);

    useEffect(() => {
        if (open && channel) {
            setDraft(channel);
            setGwSearch("");
            setGwFilter("all");
            setGwOnlyDegraded(false);
            setModelSearch("");
            setModelCapFilter("all");
        }
    }, [open, channel]);

    const loadGatewayHealth = (force = false) => {
        setHealthLoading(true);
        void fetchModelHealthDetail(force)
            .then((data) => {
                if (data) setHealthDetail(data);
            })
            .finally(() => setHealthLoading(false));
    };

    useEffect(() => {
        if (!open || !isGateway) return;
        loadGatewayHealth(false);
        if (!canRename) return;
        setAccessLoading(true);
        void Promise.all([
            fetchModelAccessSnapshot().catch(() => null),
            fetchUsers().catch(() => []),
        ])
            .then(([snap, users]) => {
                if (snap) setAccessSnapshot(snap);
                setAccessUsers(users);
            })
            .finally(() => setAccessLoading(false));
    }, [open, isGateway, canRename]);

    useEffect(() => {
        if (!open || !isGateway) return;
        const state = readHiddenState(allEntries, useConfigStore.getState().config.hiddenGatewayModels || []);
        const nextOff = new Set(state.hiddenEntries);
        for (const entry of allEntries) {
            if (state.hiddenProviders.has(providerKeyOf(entry))) nextOff.add(entryKeyOf(entry));
            if (entry.hidden) nextOff.add(entryKeyOf(entry));
        }
        setOffProviders(new Set());
        setOffEntries(nextOff);
        setInitialOffEntries(new Set(nextOff));
        setCarryOver(state.carryOver);
    }, [open, isGateway, allEntries]);

    const combinedEntries = useMemo<GatewayEntryRow[]>(() => {
        if (!isGateway || !canRename || !accessSnapshot?.localModels?.length) return allEntries;
        const localRows: GatewayEntryRow[] = accessSnapshot.localModels.map((item) => ({
            name: item.name,
            label: item.label,
            channel: item.channel,
            providerId: item.providerId,
            capability: capabilityFromCaps(item.caps),
            local: true,
        }));
        // 之前是 [...allEntries, ...localRows] 恒定追加末尾 → 拖完 persistOrder 重算后本地行被弹回最后。
        // 现在合并后按全局名次稳定排序（与画布下拉同一口径 stableSortByRank），无名次排最后保持原序。
        return mergeGatewayRowsByRank(allEntries, localRows, localModelRanks, entryKeyOf);
    }, [isGateway, canRename, allEntries, accessSnapshot?.localModels, localModelRanks]);

    useEffect(() => {
        if (!open) return;
        setOrderedEntries(groupByCapability(combinedEntries));
    }, [open, combinedEntries]);

    const gatewayDirtyCount = useMemo(() => {
        if (!isGateway) return 0;
        let diff = 0;
        for (const k of offEntries) if (!initialOffEntries.has(k)) diff += 1;
        for (const k of initialOffEntries) if (!offEntries.has(k)) diff += 1;
        return diff;
    }, [isGateway, offEntries, initialOffEntries]);

    if (!draft) return null;

    const showPresets = !draft.apiKey.trim() && (!draft.baseUrl.trim() || draft.baseUrl.trim() === defaultBaseUrlForApiFormat(draft.apiFormat));
    const cardSurfaceStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.025)" : "rgba(0, 0, 0, 0.018)",
        border: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid rgba(0, 0, 0, 0.07)",
    } as const;

    const patch = (value: Partial<ModelChannel>) => setDraft((current) => (current ? { ...current, ...value } : current));
    const setModels = (models: ChannelModel[]) => patch({ models });

    const changeApiFormat = (apiFormat: ApiCallFormat) => {
        const baseUrl = !draft.baseUrl.trim() || draft.baseUrl.trim() === defaultBaseUrlForApiFormat(draft.apiFormat) ? defaultBaseUrlForApiFormat(apiFormat) : draft.baseUrl;
        patch({ apiFormat, baseUrl });
    };

    const applySelection = (names: string[]) => {
        const map = new Map(draft.models.map((model) => [model.name, model]));
        setModels(names.map((name) => map.get(name) || { name, capability: guessCapability(name) }));
    };

    const setCapability = (name: string, capability: ModelCapability) => setModels(draft.models.map((model) => (model.name === name ? { ...model, capability } : model)));
    const setScript = (name: string, script: string) => setModels(draft.models.map((model) => (model.name === name ? { ...model, script: script || undefined } : model)));
    const removeModel = (name: string) => setModels(draft.models.filter((model) => model.name !== name));

    const submitRename = async () => {
        if (!renameTarget) return;
        const nextLabel = stripLineSuffix(renameTarget.label);
        setRenameSaving(true);
        try {
            const result = await setProviderModelLabel(renameTarget.providerId, renameTarget.model, nextLabel);
            if (!result.matched) {
                message.error(t("config.channelEditor.renameModelNotFound"));
                return;
            }
            message.success(t("config.channelEditor.renameModelSaved"));
            setRenameTarget(null);
            await useSettingsStore.getState().load(useUserStore.getState().token || undefined);
            // 本地行名字来自 accessSnapshot.localModels（服务端 buildAccessSnapshot），要重新拉一次快照；
            // 再让网关渠道按同一份 settings 重建（写法照抄 persistOrder 的 syncGatewayChannel）。
            const snap = await fetchModelAccessSnapshot().catch(() => null);
            if (snap) setAccessSnapshot(snap);
            syncGatewayChannel(useUserStore.getState().token || "", useSettingsStore.getState().settings);
            setEntriesRevision((current) => current + 1);
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        } finally {
            setRenameSaving(false);
        }
    };

    const submitVideoSpec = async (payload: VideoModelEditPayload) => {
        if (!videoSpecTarget) return;
        setVideoSpecSaving(true);
        try {
            if (payload.labelChanged) {
                const labelRes = await setProviderModelLabel(videoSpecTarget.providerId, videoSpecTarget.model, stripLineSuffix(payload.label));
                if (!labelRes.matched) {
                    message.error(t("config.channelEditor.renameModelNotFound"));
                    return;
                }
            }
            if (payload.specChanged) {
                const specRes = await setProviderModelVideoSpec(videoSpecTarget.providerId, videoSpecTarget.model, payload.spec);
                if (!specRes.matched) {
                    message.error("未找到对应的渠道或模型，未保存");
                    return;
                }
            }
            if (payload.specChanged && !payload.spec && !payload.labelChanged) {
                message.success("已恢复内置默认参数");
            } else {
                message.success("视频模型配置已保存并生效");
            }
            setVideoSpecTarget(null);
            await useSettingsStore.getState().load(useUserStore.getState().token || undefined);
            const snap = await fetchModelAccessSnapshot().catch(() => null);
            if (snap) setAccessSnapshot(snap);
            syncGatewayChannel(useUserStore.getState().token || "", useSettingsStore.getState().settings);
            await hydrateChannelsFromServer();
            setEntriesRevision((current) => current + 1);
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        } finally {
            setVideoSpecSaving(false);
        }
    };

    const submitImageSpec = async (payload: ImageModelEditPayload) => {
        if (!imageSpecTarget) return;
        setImageSpecSaving(true);
        try {
            if (payload.labelChanged) {
                const labelRes = await setProviderModelLabel(imageSpecTarget.providerId, imageSpecTarget.model, stripLineSuffix(payload.label));
                if (!labelRes.matched) {
                    message.error(t("config.channelEditor.renameModelNotFound"));
                    return;
                }
            }
            if (payload.specChanged) {
                const specRes = await setProviderModelImageSpec(imageSpecTarget.providerId, imageSpecTarget.model, payload.spec);
                if (!specRes.matched) {
                    message.error("未找到对应的渠道或模型，未保存");
                    return;
                }
            }
            if (payload.specChanged && !payload.spec && !payload.labelChanged) {
                message.success("已恢复内置默认参数");
            } else {
                message.success("生图模型配置已保存并生效");
            }
            setImageSpecTarget(null);
            await useSettingsStore.getState().load(useUserStore.getState().token || undefined);
            const snap = await fetchModelAccessSnapshot().catch(() => null);
            if (snap) setAccessSnapshot(snap);
            syncGatewayChannel(useUserStore.getState().token || "", useSettingsStore.getState().settings);
            await hydrateChannelsFromServer();
            setEntriesRevision((current) => current + 1);
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        } finally {
            setImageSpecSaving(false);
        }
    };

    const confirmOrSubmitRename = () => {
        if (!renameTarget) return;
        if (!stripLineSuffix(renameTarget.label)) {
            modal.confirm({
                title: t("config.channelEditor.renameModelClearConfirmTitle"),
                content: t("config.channelEditor.renameModelClearConfirmBody", { model: renameTarget.model }),
                okText: t("common.confirm"),
                cancelText: t("common.cancel"),
                okButtonProps: { danger: true },
                zIndex: 1400,
                onOk: () => submitRename(),
            });
            return;
        }
        void submitRename();
    };

    const toggleEntry = (key: string, visible: boolean) =>
        setOffEntries((current) => {
            const next = new Set(current);
            if (visible) next.delete(key);
            else next.add(key);
            return next;
        });

    const moveItem = (list: GatewayEntryRow[], from: number, to: number) => {
        if (from === to) return list;
        const next = [...list];
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved);
        return next;
    };

    const persistOrder = async (entries: GatewayEntryRow[]) => {
        try {
            setSavingOrder(true);
            await setModelOrder(entries.map((entry) => entryKeyOf(entry)));
            await useSettingsStore.getState().load(useUserStore.getState().token || undefined);
            syncGatewayChannel(useUserStore.getState().token || "", useSettingsStore.getState().settings);
            await hydrateChannelsFromServer();
            setEntriesRevision((current) => current + 1);
            message.success(t("config.channelEditor.gatewayOrderSaved"));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("config.channelEditor.gatewayOrderFailed"));
        } finally {
            setSavingOrder(false);
        }
    };

    const handleSaveModelAccess = async (entry: GatewayEntryRow, mode: ModelAccessMode, users: string[]) => {
        const key = entryKeyOf(entry);
        setSavingAccessKey(key);
        try {
            const nextSnap = await updateModelAccessRule(key, mode, users);
            setAccessSnapshot(nextSnap);
            // 同步本地 hiddenGatewayModels 与服务端 hidden 规则，避免旧 localStorage 残留挡住刚恢复显示的模型
            const nextHiddenKeys = Object.values(nextSnap.rules || {})
                .filter((r) => r.mode === "hidden")
                .map((r) => r.entryKey);
            useConfigStore.getState().updateConfig("hiddenGatewayModels", nextHiddenKeys);
            setOffEntries((current) => {
                const next = new Set(current);
                if (mode === "hidden") next.add(key);
                else next.delete(key);
                return next;
            });
            setInitialOffEntries((current) => {
                const next = new Set(current);
                if (mode === "hidden") next.add(key);
                else next.delete(key);
                return next;
            });
            await useSettingsStore.getState().load(useUserStore.getState().token || undefined);
            syncGatewayChannel(useUserStore.getState().token || "", useSettingsStore.getState().settings);
            setEntriesRevision((current) => current + 1);
            message.success("可见范围已更新");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存可见范围失败");
            throw error;
        } finally {
            setSavingAccessKey("");
        }
    };

    const reorderSection = (cap: ModelCapability, from: number, to: number) => {
        const section = orderedEntries.filter((entry) => entry.capability === cap);
        const moved = moveItem(section, from, to);
        const rebuilt: GatewayEntryRow[] = [];
        for (const c of CAPABILITY_SECTION_ORDER) {
            rebuilt.push(...(c === cap ? moved : orderedEntries.filter((entry) => entry.capability === c)));
        }
        setOrderedEntries(rebuilt);
        void persistOrder(rebuilt);
    };

    const handleDropSection = (cap: ModelCapability, to: number) => {
        const from = dragFromRef.current;
        dragFromRef.current = null;
        setDragCtx(null);
        if (!from || from.cap !== cap || from.index === to) return;
        reorderSection(cap, from.index, to);
    };

    const handleClose = () => {
        if (isGateway && gatewayDirtyCount > 0) {
            modal.confirm({
                title: "放弃未保存的显示设置？",
                content: `当前有 ${gatewayDirtyCount} 项模型显示开关尚未保存。`,
                okText: "放弃",
                cancelText: "继续编辑",
                okButtonProps: { danger: true },
                zIndex: 1400,
                onOk: onClose,
            });
            return;
        }
        onClose();
    };

    const save = async () => {
        const next = { ...draft, name: draft.name.trim() || t("config.channels.unnamed"), models: normalizeChannelModels(draft.models) };
        setSavingDrawer(true);
        try {
            if (isGateway) await onSave(next, buildHiddenGatewayModels(allEntries, offProviders, offEntries, carryOver));
            else await onSave(next);
            onClose();
        } catch {
            /* 校验或保存失败由上层提示，保持抽屉开启保留草稿 */
        } finally {
            setSavingDrawer(false);
        }
    };

    // 过滤后的网关列表（开启搜索/筛选时禁用拖拽，避免下标错位）
    const isGatewayFiltered = Boolean(gwSearch.trim()) || gwFilter !== "all" || gwOnlyDegraded;
    const gwKeyword = gwSearch.trim().toLowerCase();
    const sharedHealthKeys = (() => {
        const counts = new Map<string, number>();
        for (const item of orderedEntries) {
            const key = modelHealthKey(item.name);
            if (key) counts.set(key, (counts.get(key) || 0) + 1);
        }
        return new Set(Array.from(counts.entries()).filter(([, count]) => count > 1).map(([key]) => key));
    })();
    const entryHealthOf = (entry: GatewayEntryRow) =>
        resolveGatewayEntryHealth(healthDetail, entry, {
            allowModelFallback: !sharedHealthKeys.has(modelHealthKey(entry.name)),
        });

    const ruleOf = (entry: GatewayEntryRow) =>
        getEffectiveModelAccessRule(
            accessSnapshot?.rules,
            entryKeyOf(entry),
            accessSnapshot ? false : Boolean(entry.hidden),
        );

    const visibleGatewayCount = orderedEntries.filter((entry) => {
        if (canRename) return ruleOf(entry).mode !== "hidden";
        return !offEntries.has(entryKeyOf(entry));
    }).length;
    const restrictedGatewayCount = canRename
        ? orderedEntries.filter((entry) => isRuleUserRestricted(ruleOf(entry))).length
        : 0;
    const hiddenGatewayCount = orderedEntries.length - visibleGatewayCount;
    const degradedGatewayCount = orderedEntries.filter((entry) => {
        const { data } = entryHealthOf(entry);
        return isDegradedHealth(data);
    }).length;

    const renderEntryRow = (entry: GatewayEntryRow, cap: ModelCapability, localIndex: number) => {
        const key = entryKeyOf(entry);
        const rule = ruleOf(entry);
        const visible = canRename ? rule.mode !== "hidden" : !offEntries.has(key);
        const displayName = stripLineSuffix(entry.label) || entry.name;
        const showUpstream = displayName !== entry.name;
        const isDragging = dragCtx?.cap === cap && dragCtx?.index === localIndex;
        const rowDraggable = canDrag && !isGatewayFiltered;
        const { data: entryHealth } = entryHealthOf(entry);
        const subMetaParts: string[] = [showUpstream ? `${entry.name} · ${entry.channel}` : entry.channel];
        if (entryHealth?.d7.total) subMetaParts.push(`7d ${entryHealth.d7.total}次`);
        if (entryHealth?.avgDurationMs) subMetaParts.push(`均耗 ${formatDurationCompact(entryHealth.avgDurationMs)}`);
        if (entryHealth?.lastFailAt) subMetaParts.push(`末次失败 ${formatRelativeTime(entryHealth.lastFailAt)}`);

        return (
            <div
                key={key}
                draggable={rowDraggable}
                onDragStart={(event) => {
                    if (!rowDraggable) return;
                    dragFromRef.current = { cap, index: localIndex };
                    setDragCtx({ cap, index: localIndex });
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", key);
                }}
                onDragOver={(event) => {
                    if (!rowDraggable || !dragFromRef.current || dragFromRef.current.cap !== cap) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                }}
                onDrop={(event) => {
                    if (!rowDraggable) return;
                    event.preventDefault();
                    handleDropSection(cap, localIndex);
                }}
                onDragEnd={() => {
                    dragFromRef.current = null;
                    setDragCtx(null);
                }}
                className={cn(
                    "group flex items-center gap-3 rounded-[9px] px-2.5 py-2.5 transition-colors hover:bg-black/[0.03] dark:hover:bg-white/[0.04]",
                    isDragging && "opacity-45",
                    !visible && "opacity-60",
                )}
            >
                {canDrag ? (
                    <GripVertical
                        className={cn(
                            "size-4 shrink-0 transition-opacity",
                            rowDraggable
                                ? "cursor-grab text-neutral-300 group-hover:text-neutral-400 active:cursor-grabbing dark:text-neutral-700 dark:group-hover:text-neutral-500"
                                : "cursor-not-allowed opacity-20",
                        )}
                        aria-label={t("config.channelEditor.gatewayDragHandle")}
                    />
                ) : null}
                <div className="min-w-0 flex-1" title={showUpstream ? `${displayName} ← ${entry.name}` : displayName}>
                    <div className="truncate text-[13px] font-medium leading-5" style={{ color: isDark ? "#f5f5f5" : "#171717" }}>
                        {displayName}
                    </div>
                    <div className="mt-0.5 truncate text-[11px] leading-4 text-neutral-400 dark:text-neutral-500">
                        {subMetaParts.join(" · ")}
                    </div>
                </div>
                <ModelHealthMatrix entry={entryHealth} loading={healthLoading && !healthDetail} />
                <div className="flex shrink-0 items-center gap-1.5 pl-1">
                    {canRename ? (
                        <Button
                            type="text"
                            size="small"
                            className={cn(
                                "shrink-0 px-1.5 transition-opacity",
                                (entry.capability === "video" && !entry.local && entry.videoSpec && !entry.videoSpec.metaOnly) ||
                                    (entry.capability === "image" && !entry.local && entry.imageSpec && !entry.imageSpec.metaOnly)
                                    ? "opacity-85 group-hover:opacity-100"
                                    : "opacity-45 group-hover:opacity-100",
                            )}
                            aria-label={
                                entry.capability === "video" && !entry.local
                                    ? "编辑视频模型名称与参数"
                                    : entry.capability === "image" && !entry.local
                                      ? "编辑生图模型名称与参数"
                                      : t("config.channelEditor.renameModel")
                            }
                            title={
                                entry.capability === "video" && !entry.local
                                    ? entry.videoSpec
                                        ? entry.videoSpec.metaOnly
                                            ? "编辑视频模型（已配置说明/提示）"
                                            : "编辑视频模型（已自定义参数）"
                                        : "编辑视频模型名称与参数规格"
                                    : entry.capability === "image" && !entry.local
                                      ? entry.imageSpec
                                          ? entry.imageSpec.metaOnly
                                              ? "编辑生图模型（已配置说明/提示）"
                                              : "编辑生图模型（已自定义参数）"
                                          : "编辑生图模型名称与参数规格"
                                      : t("config.channelEditor.renameModelTitle", { model: entry.name })
                            }
                            icon={<Pencil className="size-3.5" />}
                            onClick={() => {
                                if (entry.capability === "video" && !entry.local) {
                                    setVideoSpecTarget({
                                        providerId: entry.providerId || "",
                                        model: entry.name,
                                        label: stripLineSuffix(entry.label),
                                        spec: entry.videoSpec || null,
                                    });
                                    return;
                                }
                                if (entry.capability === "image" && !entry.local) {
                                    setImageSpecTarget({
                                        providerId: entry.providerId || "",
                                        model: entry.name,
                                        label: stripLineSuffix(entry.label),
                                        spec: entry.imageSpec || null,
                                    });
                                    return;
                                }
                                setRenameTarget({ providerId: entry.providerId || "", model: entry.name, label: stripLineSuffix(entry.label) });
                            }}
                        />
                    ) : null}
                    {canRename ? (
                        <ModelVisibilityPopover
                            rule={rule}
                            users={accessUsers}
                            loadingUsers={accessLoading}
                            saving={savingAccessKey === key}
                            onSave={(mode, users) => handleSaveModelAccess(entry, mode, users)}
                        />
                    ) : (
                        <Switch
                            size="small"
                            checked={visible}
                            title={t("config.channelEditor.gatewayEntryVisible", { model: entry.name })}
                            onChange={(checked) => toggleEntry(key, checked)}
                        />
                    )}
                </div>
            </div>
        );
    };

    const gatewaySections = CAPABILITY_SECTION_ORDER.map((cap) => {
        const entries = orderedEntries.filter((entry) => {
            if (entry.capability !== cap) return false;
            const rule = ruleOf(entry);
            const visible = canRename ? rule.mode !== "hidden" : !offEntries.has(entryKeyOf(entry));
            if (gwFilter === "visible" && !visible) return false;
            if (gwFilter === "hidden" && visible) return false;
            if (gwFilter === "restricted" && !isRuleUserRestricted(rule)) return false;
            if (gwOnlyDegraded) {
                const { data } = entryHealthOf(entry);
                if (!isDegradedHealth(data)) return false;
            }
            if (gwKeyword) {
                const text = `${entry.label || ""} ${entry.name} ${entry.channel}`.toLowerCase();
                if (!text.includes(gwKeyword)) return false;
            }
            return true;
        });
        return { cap, entries };
    }).filter((section) => section.entries.length > 0);

    const gatewayBody = (
        <div className="space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <SlidingTabs
                    size="sm"
                    value={gwFilter}
                    onChange={(v) => setGwFilter(v as VisibilityFilter)}
                    items={[
                        { key: "all", label: `全部 ${orderedEntries.length}` },
                        { key: "visible", label: `显示中 ${visibleGatewayCount}` },
                        ...(canRename ? [{ key: "restricted", label: `受限 ${restrictedGatewayCount}` }] : []),
                        { key: "hidden", label: `已隐藏 ${hiddenGatewayCount}` },
                    ]}
                />
                <ToolbarSearchInput
                    size="sm"
                    value={gwSearch}
                    onChange={setGwSearch}
                    placeholder="搜索模型或渠道"
                    className="w-full sm:w-[210px]"
                />
            </div>

            <GatewayHealthOverviewBar
                overall={healthDetail?.overall ?? null}
                degradedCount={degradedGatewayCount}
                onlyDegraded={gwOnlyDegraded}
                onToggleOnlyDegraded={() => setGwOnlyDegraded((v) => !v)}
                loading={healthLoading}
                onRefresh={() => loadGatewayHealth(true)}
            />

            {gatewaySections.length ? (
                <div className="space-y-4">
                    {gatewaySections.map((section) => (
                        <section key={section.cap} className="rounded-[10px] p-2" style={cardSurfaceStyle}>
                            <div className="mb-1.5 flex items-center justify-between px-2 pt-0.5">
                                <span className="text-[11px] font-semibold tracking-wide text-neutral-500 dark:text-neutral-400">
                                    {t(`config.channelEditor.capabilities.${section.cap}`)}
                                </span>
                                <CountBadge count={section.entries.length} />
                            </div>
                            <div className="space-y-0.5">
                                {section.entries.map((entry, index) => renderEntryRow(entry, section.cap, index))}
                            </div>
                        </section>
                    ))}
                </div>
            ) : (
                <div className="rounded-[10px] px-4 py-12 text-center text-xs text-neutral-400" style={cardSurfaceStyle}>
                    {isGatewayFiltered ? "没有匹配的模型" : t("config.channelEditor.gatewayEmpty")}
                </div>
            )}
            {savingOrder ? <div className="text-xs text-neutral-400">{t("config.channelEditor.gatewayOrderSaving")}</div> : null}
        </div>
    );

    const filteredDraftModels = draft.models.filter((model) => {
        if (modelCapFilter !== "all" && model.capability !== modelCapFilter) return false;
        const kw = modelSearch.trim().toLowerCase();
        return !kw || model.name.toLowerCase().includes(kw);
    });

    return (
        <Drawer
            open={open}
            width={isGateway ? "min(780px, 100vw)" : "min(640px, 100vw)"}
            title={
                <div className="flex items-center gap-2">
                    <span>{isGateway ? t("config.channelEditor.gatewayTitle") : t("config.channelEditor.title")}</span>
                    {isGateway ? <CountBadge count={orderedEntries.length} /> : null}
                </div>
            }
            onClose={handleClose}
            // 关闭后整棵抽屉卸载：内容随 destroyOnHidden 销毁，关闭动画结束再清空草稿让组件返回 null，
            // DOM 里不残留渠道名 / API Key 明文 / 网关地址，也不会多次打开后堆积 dialog。
            destroyOnHidden
            afterOpenChange={(visible) => {
                if (visible) return;
                setDraft(null);
                setSelectOpen(false);
                setScriptTarget(null);
                setRenameTarget(null);
            }}
            styles={{ body: { paddingTop: 16 } }}
            extra={
                isGateway && canRename ? (
                    <SurfaceButton size="sm" onClick={handleClose} disabled={savingDrawer}>
                        完成
                    </SurfaceButton>
                ) : (
                    <div className="flex items-center gap-2">
                        <SurfaceButton size="sm" onClick={handleClose} disabled={savingDrawer}>
                            {t("common.cancel")}
                        </SurfaceButton>
                        <SurfaceButton variant="primary" size="sm" onClick={() => void save()} disabled={savingDrawer}>
                            {savingDrawer ? "保存中..." : isGateway && gatewayDirtyCount > 0 ? `${t("common.save")} (${gatewayDirtyCount})` : t("common.save")}
                        </SurfaceButton>
                    </div>
                )
            }
        >
            {isGateway ? (
                gatewayBody
            ) : (
                <div className="space-y-5">
                    {showPresets && PROVIDER_PRESETS.length > 0 ? (
                        <div className="rounded-[10px] p-3" style={cardSurfaceStyle}>
                            <div className="mb-2 text-xs font-semibold text-neutral-500 dark:text-neutral-400">
                                {t("config.channelEditor.quickPresets")}
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                                {PROVIDER_PRESETS.map((preset) => (
                                    <SurfaceButton
                                        key={preset.key}
                                        size="sm"
                                        onClick={() => patch({ name: preset.name, baseUrl: preset.baseUrl, apiFormat: preset.apiFormat })}
                                    >
                                        {preset.name}
                                    </SurfaceButton>
                                ))}
                            </div>
                        </div>
                    ) : null}

                    <div className="grid gap-3.5 md:grid-cols-2">
                        <label className="block">
                            <span className="mb-1.5 block text-xs font-medium text-neutral-500 dark:text-neutral-400">{t("config.channelEditor.name")}</span>
                            <Input value={draft.name} onChange={(event) => patch({ name: event.target.value })} placeholder="例如 OpenAI / 中转站" name="channel-name" autoComplete="off" data-1p-ignore data-lpignore="true" />
                        </label>
                        <label className="block">
                            <span className="mb-1.5 block text-xs font-medium text-neutral-500 dark:text-neutral-400">{t("config.channelEditor.protocol")}</span>
                            <Select className="w-full" value={draft.apiFormat} options={apiFormatOptions} onChange={changeApiFormat} />
                        </label>
                        <label className="block md:col-span-2">
                            <span className="mb-1.5 block text-xs font-medium text-neutral-500 dark:text-neutral-400">{t("config.channelEditor.baseUrl")}</span>
                            <Input value={draft.baseUrl} onChange={(event) => patch({ baseUrl: event.target.value })} placeholder="https://api.example.com" type="url" name="channel-base-url" autoComplete="off" data-1p-ignore data-lpignore="true" />
                        </label>
                        <label className="block md:col-span-2">
                            <span className="mb-1.5 block text-xs font-medium text-neutral-500 dark:text-neutral-400">API Key</span>
                            <Input.Password value={draft.apiKey} onChange={(event) => patch({ apiKey: event.target.value })} placeholder="sk-..." name="channel-api-key" autoComplete="new-password" data-1p-ignore data-lpignore="true" />
                        </label>
                    </div>

                    <div className="flex items-center justify-between gap-3 rounded-[10px] px-3.5 py-3" style={cardSurfaceStyle}>
                        <div className="min-w-0">
                            <div className="text-[13px] font-medium" style={{ color: isDark ? "#f5f5f5" : "#171717" }}>
                                {t("config.channelEditor.useProxy")}
                            </div>
                            <div className="mt-0.5 text-xs text-neutral-500">{t("config.channelEditor.useProxyHint")}</div>
                        </div>
                        <Switch size="small" checked={Boolean(draft.useProxy)} onChange={(checked) => patch({ useProxy: checked })} />
                    </div>

                    <div>
                        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                                <span className="text-sm font-semibold">{t("config.channelEditor.models")}</span>
                                <CountBadge count={draft.models.length} />
                            </div>
                            <SurfaceButton variant="primary" size="sm" onClick={() => setSelectOpen(true)}>
                                <ListPlus className="size-3.5" />
                                <span>{t("config.channelEditor.selectModels")}</span>
                            </SurfaceButton>
                        </div>

                        {draft.models.length > 6 ? (
                            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                                <SlidingTabs
                                    size="sm"
                                    value={modelCapFilter}
                                    onChange={(v) => setModelCapFilter(v as ModelCapFilter)}
                                    items={[
                                        { key: "all", label: "全部" },
                                        ...capabilityOptions.map((c) => ({ key: c.value, label: c.label })),
                                    ]}
                                />
                                <Input
                                    size="small"
                                    allowClear
                                    prefix={<Search className="size-3.5 text-neutral-400" />}
                                    value={modelSearch}
                                    onChange={(e) => setModelSearch(e.target.value)}
                                    placeholder="筛选模型"
                                    className="!w-full sm:!w-[170px]"
                                />
                            </div>
                        ) : null}

                        <div className="space-y-1 rounded-[10px] p-2" style={cardSurfaceStyle}>
                            {filteredDraftModels.length ? (
                                filteredDraftModels.map((model) => (
                                    <div key={model.name} className="flex flex-wrap items-center gap-2.5 rounded-[7px] px-2.5 py-1.5 transition-colors hover:bg-black/[0.03] dark:hover:bg-white/[0.04]">
                                        <span className="min-w-0 flex-1 truncate font-mono text-xs" title={model.name}>
                                            {model.name}
                                        </span>
                                        <div className="flex shrink-0 items-center gap-1.5">
                                            <Segmented size="small" value={model.capability} options={capabilityOptions} onChange={(value) => setCapability(model.name, value as ModelCapability)} />
                                            <Button size="small" type={model.script ? "primary" : "default"} ghost={Boolean(model.script)} onClick={() => setScriptTarget({ name: model.name, capability: model.capability, value: model.script || "" })}>
                                                {t(model.script ? "config.channelEditor.scriptReady" : "config.channelEditor.script")}
                                            </Button>
                                            <Button size="small" danger type="text" icon={<Trash2 className="size-3.5" />} onClick={() => removeModel(model.name)} />
                                        </div>
                                    </div>
                                ))
                            ) : (
                                <div className="px-2 py-8 text-center text-xs text-neutral-400">
                                    {draft.models.length ? "没有匹配的模型" : t("config.channelEditor.empty")}
                                </div>
                            )}
                        </div>
                    </div>

                    <ModelSelectModal open={selectOpen} channel={draft} selectedNames={draft.models.map((model) => model.name)} onConfirm={applySelection} onClose={() => setSelectOpen(false)} />

                    {scriptTarget ? (
                        <Suspense fallback={null}>
                            <ModelScriptEditor
                                open={Boolean(scriptTarget)}
                                capability={scriptTarget.capability || "text"}
                                modelName={scriptTarget.name || ""}
                                value={scriptTarget.value || ""}
                                onSave={(script) => setScript(scriptTarget.name, script)}
                                onClose={() => setScriptTarget(null)}
                            />
                        </Suspense>
                    ) : null}
                </div>
            )}

            <Modal
                title={t("config.channelEditor.renameModelTitle")}
                open={Boolean(renameTarget)}
                onCancel={() => (renameSaving ? undefined : setRenameTarget(null))}
                onOk={confirmOrSubmitRename}
                okText={t("common.save")}
                cancelText={t("common.cancel")}
                confirmLoading={renameSaving}
                width={460}
                centered
                destroyOnHidden
                zIndex={1300}
                styles={{ body: { paddingTop: 6 } }}
            >
                <div className="space-y-3.5 pt-1">
                    <div className="flex items-baseline gap-2 text-xs">
                        <span className="shrink-0 text-neutral-500">{t("config.channelEditor.renameModelUpstream")}</span>
                        <span className="min-w-0 truncate font-mono text-neutral-700 dark:text-neutral-300" title={renameTarget?.model}>
                            {renameTarget?.model}
                        </span>
                    </div>
                    <Input
                        autoFocus
                        size="large"
                        className="w-full"
                        value={renameTarget?.label || ""}
                        placeholder={t("config.channelEditor.renameModelPlaceholder")}
                        maxLength={60}
                        status={renameTarget && renameTarget.label.length > 60 ? "error" : undefined}
                        onChange={(event) => setRenameTarget((current) => (current ? { ...current, label: event.target.value.replace(/\r?\n/g, " ") } : current))}
                        onPressEnter={confirmOrSubmitRename}
                    />
                    {renameTarget && !stripLineSuffix(renameTarget.label) ? (
                        <div className="text-xs text-amber-600 dark:text-amber-400">
                            {t("config.channelEditor.renameModelClearWarning", { model: renameTarget.model })}
                        </div>
                    ) : null}
                </div>
            </Modal>

            <ModelVideoSpecModal
                open={Boolean(videoSpecTarget)}
                modelName={videoSpecTarget?.model || ""}
                modelLabel={videoSpecTarget?.label}
                initialSpec={videoSpecTarget?.spec || null}
                copySources={orderedEntries
                    .filter((item) => item.capability === "video" && item.videoSpec && !item.videoSpec.metaOnly && !(item.providerId === videoSpecTarget?.providerId && item.name === videoSpecTarget?.model))
                    .map((item) => ({
                        key: `${item.providerId}::${item.name}`,
                        label: `${stripLineSuffix(item.label) || item.name} (${item.channel})`,
                        spec: item.videoSpec!,
                    }))}
                saving={videoSpecSaving}
                onSave={submitVideoSpec}
                onClose={() => setVideoSpecTarget(null)}
            />

            <ModelImageSpecModal
                open={Boolean(imageSpecTarget)}
                modelName={imageSpecTarget?.model || ""}
                modelLabel={imageSpecTarget?.label}
                initialSpec={imageSpecTarget?.spec || null}
                copySources={orderedEntries
                    .filter((item) => item.capability === "image" && item.imageSpec && !item.imageSpec.metaOnly && !(item.providerId === imageSpecTarget?.providerId && item.name === imageSpecTarget?.model))
                    .map((item) => ({
                        key: `${item.providerId}::${item.name}`,
                        label: `${stripLineSuffix(item.label) || item.name} (${item.channel})`,
                        spec: item.imageSpec!,
                    }))}
                saving={imageSpecSaving}
                onSave={submitImageSpec}
                onClose={() => setImageSpecTarget(null)}
            />
        </Drawer>
    );
}
