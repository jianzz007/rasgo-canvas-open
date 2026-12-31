import { App, Drawer, Select, Switch } from "antd";
import { Copy, Cpu, EyeOff, RotateCcw, Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { SlidingTabs, ToolbarSearchInput } from "@/components/ui/sliding-tabs";
import { SurfaceButton } from "@/components/ui/surface-controls";
import type { AuthUser } from "@/services/api/auth";
import {
    fetchModelAccessSnapshot,
    getEffectiveModelAccessRule,
    isModelAllowedForUser,
    resetUserModelAccess,
    updateUserModelAccess,
    type ModelAccessRule,
    type ModelAccessSnapshot,
} from "@/services/api/model-access";
import type { PublicModelEntry } from "@/services/api/settings";
import { gatewayEntryKey, type ModelCapability } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { cn } from "@/lib/utils";

type CapabilityFilter = "all" | ModelCapability;

type AccessModelItem = {
    entryKey: string;
    name: string;
    label: string;
    channel: string;
    providerId: string;
    capability: ModelCapability;
    isLocal: boolean;
    rule: ModelAccessRule;
};

type UserModelAccessDrawerProps = {
    open: boolean;
    user: AuthUser | null;
    allUsers: AuthUser[];
    snapshot: ModelAccessSnapshot | null;
    onClose: () => void;
    onSaved: (nextSnapshot: ModelAccessSnapshot) => void;
};

function capOf(caps: string[] | undefined): ModelCapability {
    if (caps?.includes("image")) return "image";
    if (caps?.includes("video")) return "video";
    if (caps?.includes("audio")) return "audio";
    return "text";
}

function stripLineSuffix(label: string | undefined): string {
    return String(label || "").replace(/（线路 \d+）$/, "").trim();
}

export function UserModelAccessDrawer({
    open,
    user,
    allUsers,
    snapshot,
    onClose,
    onSaved,
}: UserModelAccessDrawerProps) {
    const { message } = App.useApp();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const settings = useSettingsStore((state) => state.settings);

    const [capFilter, setCapFilter] = useState<CapabilityFilter>("all");
    const [search, setSearch] = useState("");
    const [onlyDisabled, setOnlyDisabled] = useState(false);
    const [liveSnapshot, setLiveSnapshot] = useState<ModelAccessSnapshot | null>(snapshot);
    const [draftAllowed, setDraftAllowed] = useState<Record<string, boolean>>({});
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        setLiveSnapshot(snapshot);
    }, [snapshot]);

    // 每次打开抽屉拉取最新规则与模型目录，确保与「渠道 → 内置网关」侧修改双向即时同步
    useEffect(() => {
        if (!open || !user) return;
        let cancelled = false;
        void fetchModelAccessSnapshot()
            .then((fresh) => {
                if (!cancelled) {
                    setLiveSnapshot(fresh);
                    onSaved(fresh);
                }
            })
            .catch(() => undefined);
        return () => {
            cancelled = true;
        };
    }, [open, user?.id]);

    // 汇总平台云端模型 + 本地引擎模型，统一用 entryKey 映射
    const catalog = useMemo<AccessModelItem[]>(() => {
        const activeSnap = liveSnapshot || snapshot;
        const rules = activeSnap?.rules;
        const items: AccessModelItem[] = [];
        const seen = new Set<string>();

        const localModels = activeSnap?.localModels || [];
        for (const item of localModels) {
            const key = gatewayEntryKey({ providerId: item.providerId, model: item.name });
            if (!key || seen.has(key)) continue;
            seen.add(key);
            items.push({
                entryKey: key,
                name: item.name,
                label: item.label || item.name,
                channel: item.channel || "本地引擎",
                providerId: item.providerId,
                capability: capOf(item.caps),
                isLocal: true,
                rule: getEffectiveModelAccessRule(rules, key, false),
            });
        }

        const cloudEntries: PublicModelEntry[] = (
            settings?.modelChannel?.allModelEntries ||
            settings?.modelChannel?.availableModelEntries ||
            []
        ).filter((e) => !e.personal);

        for (const entry of cloudEntries) {
            const key = gatewayEntryKey({ providerId: entry.providerId || entry.channel, model: entry.name });
            if (!key || seen.has(key)) continue;
            seen.add(key);
            items.push({
                entryKey: key,
                name: entry.name,
                label: stripLineSuffix(entry.label) || entry.name,
                channel: entry.channel || entry.providerId,
                providerId: entry.providerId || entry.channel,
                capability: capOf(entry.caps),
                isLocal: false,
                rule: getEffectiveModelAccessRule(rules, key, Boolean(entry.hidden)),
            });
        }
        return items;
    }, [liveSnapshot, snapshot, settings]);

    const initialAllowed = useMemo(() => {
        const map: Record<string, boolean> = {};
        if (!user) return map;
        for (const item of catalog) {
            map[item.entryKey] = isModelAllowedForUser(item.rule, user.id);
        }
        return map;
    }, [catalog, user]);

    useEffect(() => {
        if (!open || !user) return;
        setCapFilter("all");
        setSearch("");
        setOnlyDisabled(false);
        setDraftAllowed({ ...initialAllowed });
    }, [open, user?.id, initialAllowed]);

    const changedUpdates = useMemo(() => {
        const out: Array<{ entryKey: string; allowed: boolean }> = [];
        for (const item of catalog) {
            if (item.rule.mode === "hidden") continue;
            const initial = Boolean(initialAllowed[item.entryKey]);
            const current = Boolean(draftAllowed[item.entryKey]);
            if (initial !== current) {
                out.push({ entryKey: item.entryKey, allowed: current });
            }
        }
        return out;
    }, [catalog, initialAllowed, draftAllowed]);

    const hasUserOverrides = useMemo(() => {
        if (!user) return false;
        return catalog.some((item) => {
            if (item.rule.mode === "hidden") return false;
            const defaultAllowed = item.rule.mode === "all";
            return Boolean(draftAllowed[item.entryKey]) !== defaultAllowed;
        });
    }, [catalog, draftAllowed, user]);

    const copySourceOptions = useMemo(() => {
        if (!user) return [];
        const activeSnap = liveSnapshot || snapshot;
        return allUsers
            .filter((u) => u.id !== user.id && u.serverRole !== "admin" && u.serverRole !== "superadmin")
            .map((u) => {
                const summary = activeSnap?.userSummaries?.[u.id];
                const tags: string[] = [];
                if (summary?.denied) tags.push(`禁${summary.denied}`);
                if (summary?.allowlisted) tags.push(`专${summary.allowlisted}`);
                const name = u.displayName || u.username;
                return {
                    value: u.id,
                    label: tags.length ? `${name} · ${tags.join(" ")}` : name,
                };
            });
    }, [allUsers, user, liveSnapshot, snapshot]);

    const filteredItems = useMemo(() => {
        const kw = search.trim().toLowerCase();
        return catalog.filter((item) => {
            if (capFilter !== "all" && item.capability !== capFilter) return false;
            if (onlyDisabled && draftAllowed[item.entryKey]) return false;
            if (kw) {
                const text = `${item.label} ${item.name} ${item.channel}`.toLowerCase();
                if (!text.includes(kw)) return false;
            }
            return true;
        });
    }, [catalog, capFilter, onlyDisabled, search, draftAllowed]);

    const groups = useMemo(() => {
        const map = new Map<string, { id: string; channel: string; isLocal: boolean; items: AccessModelItem[] }>();
        for (const item of filteredItems) {
            const gid = item.isLocal ? "__local__" : item.providerId || item.channel;
            const existing = map.get(gid);
            if (existing) existing.items.push(item);
            else map.set(gid, { id: gid, channel: item.channel, isLocal: item.isLocal, items: [item] });
        }
        return Array.from(map.values());
    }, [filteredItems]);

    const totalDisabledCount = useMemo(
        () => catalog.filter((item) => item.rule.mode !== "hidden" && !draftAllowed[item.entryKey]).length,
        [catalog, draftAllowed],
    );

    const toggleOne = (entryKey: string, allowed: boolean) => {
        setDraftAllowed((prev) => ({ ...prev, [entryKey]: allowed }));
    };

    const toggleGroup = (items: AccessModelItem[], allowed: boolean) => {
        setDraftAllowed((prev) => {
            const next = { ...prev };
            for (const item of items) {
                if (item.rule.mode === "hidden") continue;
                next[item.entryKey] = allowed;
            }
            return next;
        });
    };

    const applyCopyFromUser = (sourceUserId: string) => {
        const source = allUsers.find((u) => u.id === sourceUserId);
        if (!source) return;
        const next: Record<string, boolean> = {};
        for (const item of catalog) {
            next[item.entryKey] = isModelAllowedForUser(item.rule, sourceUserId);
        }
        setDraftAllowed(next);
        message.info(`已载入「${source.displayName || source.username}」的权限配置`);
    };

    const handleResetDefaults = async () => {
        if (!user) return;
        setSaving(true);
        try {
            const nextSnapshot = await resetUserModelAccess(user.id);
            onSaved(nextSnapshot);
            message.success("已恢复默认模型权限");
            onClose();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "重置失败");
        } finally {
            setSaving(false);
        }
    };

    const handleSave = async () => {
        if (!user) return;
        if (!changedUpdates.length) {
            onClose();
            return;
        }
        setSaving(true);
        try {
            const nextSnapshot = await updateUserModelAccess(user.id, changedUpdates);
            onSaved(nextSnapshot);
            message.success(`已更新 ${changedUpdates.length} 项模型权限`);
            onClose();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
        } finally {
            setSaving(false);
        }
    };

    const cardStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.025)" : "rgba(0, 0, 0, 0.018)",
        borderColor: isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.07)",
    };

    return (
        <Drawer
            open={open}
            onClose={onClose}
            width="min(600px, 100vw)"
            zIndex={1350}
            destroyOnHidden
            title={
                user ? (
                    <div className="flex items-center gap-2">
                        <span className="truncate font-semibold">
                            模型权限 · {user.displayName || user.username}
                        </span>
                        {changedUpdates.length > 0 ? (
                            <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-300">
                                待保存 {changedUpdates.length}
                            </span>
                        ) : null}
                    </div>
                ) : (
                    "模型权限"
                )
            }
            extra={
                <div className="flex items-center gap-1.5">
                    {hasUserOverrides ? (
                        <SurfaceButton
                            size="sm"
                            variant="ghost"
                            disabled={saving}
                            onClick={() => void handleResetDefaults()}
                        >
                            <RotateCcw className="size-3.5" />
                            <span>恢复默认</span>
                        </SurfaceButton>
                    ) : null}
                    <SurfaceButton size="sm" disabled={saving} onClick={onClose}>
                        取消
                    </SurfaceButton>
                    <SurfaceButton
                        size="sm"
                        variant="primary"
                        disabled={saving || changedUpdates.length === 0}
                        onClick={() => void handleSave()}
                    >
                        {saving ? "保存中..." : "保存"}
                    </SurfaceButton>
                </div>
            }
        >
            <div className="space-y-3.5">
                {/* 能力筛选 + 工具栏 */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <SlidingTabs
                        size="sm"
                        value={capFilter}
                        onChange={(v) => setCapFilter(v as CapabilityFilter)}
                        items={[
                            { key: "all", label: `全部 ${catalog.length}` },
                            { key: "image", label: "图像" },
                            { key: "video", label: "视频" },
                            { key: "text", label: "文本" },
                            { key: "audio", label: "音频" },
                        ]}
                    />
                    <button
                        type="button"
                        onClick={() => setOnlyDisabled((prev) => !prev)}
                        className={cn(
                            "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors",
                            onlyDisabled
                                ? "border-amber-500/40 bg-amber-500/15 text-amber-600 dark:text-amber-300"
                                : "border-black/10 bg-transparent opacity-70 hover:opacity-100 dark:border-white/12",
                        )}
                    >
                        <span>仅看禁用</span>
                        <span className="tabular-nums opacity-75">{totalDisabledCount}</span>
                    </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                    <ToolbarSearchInput
                        value={search}
                        onChange={setSearch}
                        placeholder="搜索模型或渠道"
                        className="min-w-[180px] flex-1"
                    />
                    {copySourceOptions.length > 0 ? (
                        <Select
                            size="middle"
                            value={null}
                            placeholder={
                                <span className="inline-flex items-center gap-1.5 text-xs">
                                    <Copy className="size-3" />
                                    从其他用户复制
                                </span>
                            }
                            showSearch
                            optionFilterProp="label"
                            options={copySourceOptions}
                            onChange={(val) => {
                                if (val) applyCopyFromUser(String(val));
                            }}
                            style={{ width: 196 }}
                            popupMatchSelectWidth={240}
                            getPopupContainer={(trigger) => trigger.parentElement || document.body}
                            styles={{ popup: { root: { zIndex: 1450 } } }}
                        />
                    ) : null}
                </div>

                {/* 按渠道分组的模型开关列表 */}
                {groups.length === 0 ? (
                    <div className="rounded-xl border py-12 text-center text-xs opacity-50" style={cardStyle}>
                        无匹配模型
                    </div>
                ) : (
                    <div className="space-y-3">
                        {groups.map((group) => {
                            const toggleable = group.items.filter((item) => item.rule.mode !== "hidden");
                            const enabledInGroup = toggleable.filter((item) => draftAllowed[item.entryKey]).length;
                            const allGroupOn = toggleable.length > 0 && enabledInGroup === toggleable.length;

                            return (
                                <div key={group.id} className="overflow-hidden rounded-xl border" style={cardStyle}>
                                    <div
                                        className="flex items-center justify-between gap-2 border-b px-3.5 py-2.5"
                                        style={{
                                            borderColor: isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.06)",
                                            backgroundColor: isDark ? "rgba(255,255,255,0.02)" : "rgba(0,0,0,0.015)",
                                        }}
                                    >
                                        <div className="flex min-w-0 items-center gap-2">
                                            {group.isLocal ? (
                                                <Cpu className="size-3.5 shrink-0 text-emerald-500" />
                                            ) : null}
                                            <span className="truncate text-xs font-semibold">{group.channel}</span>
                                            <span className="text-[11px] tabular-nums opacity-45">
                                                {enabledInGroup}/{group.items.length}
                                            </span>
                                        </div>
                                        {toggleable.length > 0 ? (
                                            <Switch
                                                size="small"
                                                checked={allGroupOn}
                                                onChange={(checked) => toggleGroup(group.items, checked)}
                                            />
                                        ) : null}
                                    </div>

                                    <div className="divide-y divide-black/[0.045] dark:divide-white/[0.05]">
                                        {group.items.map((item) => {
                                            const isGlobalHidden = item.rule.mode === "hidden";
                                            const isAllowlist = item.rule.mode === "allowlist";
                                            const checked = Boolean(draftAllowed[item.entryKey]);
                                            const dirty =
                                                !isGlobalHidden &&
                                                Boolean(initialAllowed[item.entryKey]) !== checked;
                                            const showUpstream = item.label !== item.name;

                                            return (
                                                <div
                                                    key={item.entryKey}
                                                    className={cn(
                                                        "flex items-center justify-between gap-3 px-3.5 py-2.5 transition-colors",
                                                        dirty && "bg-amber-500/[0.06]",
                                                        isGlobalHidden && "opacity-50",
                                                    )}
                                                >
                                                    <div className="min-w-0 flex-1">
                                                        <div className="flex items-center gap-1.5">
                                                            <span className="truncate text-[13px] font-medium">
                                                                {item.label}
                                                            </span>
                                                            {isAllowlist ? (
                                                                <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-blue-500/15 px-1.5 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-300">
                                                                    <Sparkles className="size-2.5" />
                                                                    专属
                                                                </span>
                                                            ) : null}
                                                            {isGlobalHidden ? (
                                                                <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-neutral-500/15 px-1.5 py-0.5 text-[10px] font-medium opacity-75">
                                                                    <EyeOff className="size-2.5" />
                                                                    全局隐藏
                                                                </span>
                                                            ) : null}
                                                        </div>
                                                        {showUpstream ? (
                                                            <div className="mt-0.5 truncate text-[11px] opacity-45">
                                                                {item.name}
                                                            </div>
                                                        ) : null}
                                                    </div>
                                                    <Switch
                                                        size="small"
                                                        checked={checked}
                                                        disabled={isGlobalHidden}
                                                        onChange={(val) => toggleOne(item.entryKey, val)}
                                                    />
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>
        </Drawer>
    );
}
