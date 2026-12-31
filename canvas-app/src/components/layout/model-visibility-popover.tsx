import { Popover, Tooltip } from "antd";
import { Check, EyeOff, Globe, Search, UserCheck, UserMinus, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { SurfaceButton } from "@/components/ui/surface-controls";
import type { AuthUser } from "@/services/api/auth";
import { describeModelAccessBadge, type ModelAccessMode, type ModelAccessRule } from "@/services/api/model-access";
import { useThemeStore } from "@/stores/use-theme-store";
import { cn } from "@/lib/utils";

type ModelVisibilityPopoverProps = {
    rule: ModelAccessRule;
    users: AuthUser[];
    loadingUsers?: boolean;
    saving?: boolean;
    onSave: (mode: ModelAccessMode, users: string[]) => Promise<void>;
};

export function ModelVisibilityPopover({
    rule,
    users,
    loadingUsers = false,
    saving = false,
    onSave,
}: ModelVisibilityPopoverProps) {
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const [open, setOpen] = useState(false);
    const [mode, setMode] = useState<ModelAccessMode>(rule.mode);
    const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set(rule.users));
    const [keyword, setKeyword] = useState("");
    const [submitting, setSubmitting] = useState(false);

    // 仅普通用户受按人可见性约束（管理员/超管恒可用）
    const selectableUsers = useMemo(
        () => users.filter((u) => u.serverRole !== "admin" && u.serverRole !== "superadmin"),
        [users],
    );

    const userMap = useMemo(() => new Map(selectableUsers.map((u) => [u.id, u])), [selectableUsers]);

    useEffect(() => {
        if (!open) return;
        setMode(rule.mode);
        setSelectedIds(new Set(rule.users));
        setKeyword("");
    }, [open, rule.mode, rule.users]);

    const filteredUsers = useMemo(() => {
        const kw = keyword.trim().toLowerCase();
        const list = kw
            ? selectableUsers.filter(
                  (u) =>
                      u.username.toLowerCase().includes(kw) ||
                      (u.displayName || "").toLowerCase().includes(kw),
              )
            : selectableUsers;
        return [...list].sort((a, b) => {
            const aChecked = selectedIds.has(a.id) ? 0 : 1;
            const bChecked = selectedIds.has(b.id) ? 0 : 1;
            if (aChecked !== bChecked) return aChecked - bChecked;
            return (a.displayName || a.username).localeCompare(b.displayName || b.username, "zh-CN");
        });
    }, [selectableUsers, keyword, selectedIds]);

    const handleModeChange = (nextMode: string) => {
        const typed = nextMode as ModelAccessMode;
        if (typed === mode) return;
        setMode(typed);
        // 切换模式时清空已选，避免把黑名单人员误带进白名单
        setSelectedIds(typed === rule.mode ? new Set(rule.users) : new Set());
    };

    const toggleUser = (userId: string) => {
        setSelectedIds((prev) => {
            const next = new Set(prev);
            if (next.has(userId)) next.delete(userId);
            else next.add(userId);
            return next;
        });
    };

    const dirty = useMemo(() => {
        if (mode !== rule.mode) return true;
        if (mode === "hidden") return false;
        if (selectedIds.size !== rule.users.length) return true;
        return rule.users.some((id) => !selectedIds.has(id));
    }, [mode, selectedIds, rule]);

    const handleSave = async () => {
        setSubmitting(true);
        try {
            await onSave(mode, mode === "hidden" ? [] : Array.from(selectedIds));
            setOpen(false);
        } finally {
            setSubmitting(false);
        }
    };

    const badge = describeModelAccessBadge(rule);
    const tooltipText = useMemo(() => {
        if (rule.mode === "hidden" || rule.users.length === 0) return "";
        const names = rule.users
            .map((id) => {
                const u = userMap.get(id);
                return u ? u.displayName || u.username : id;
            })
            .slice(0, 8);
        const suffix = rule.users.length > 8 ? ` 等 ${rule.users.length} 人` : "";
        return rule.mode === "allowlist"
            ? `仅可见：${names.join("、")}${suffix}`
            : `已排除：${names.join("、")}${suffix}`;
    }, [rule, userMap]);

    const pillStyle = (() => {
        if (badge.tone === "amber") {
            return {
                backgroundColor: isDark ? "rgba(245, 158, 11, 0.14)" : "rgba(245, 158, 11, 0.12)",
                borderColor: isDark ? "rgba(251, 191, 36, 0.34)" : "rgba(217, 119, 6, 0.30)",
                color: isDark ? "#fbbf24" : "#b45309",
            };
        }
        if (badge.tone === "blue") {
            return {
                backgroundColor: isDark ? "rgba(59, 130, 246, 0.16)" : "rgba(59, 130, 246, 0.10)",
                borderColor: isDark ? "rgba(96, 165, 250, 0.38)" : "rgba(37, 99, 235, 0.28)",
                color: isDark ? "#93c5fd" : "#1d4ed8",
            };
        }
        if (badge.tone === "muted") {
            return {
                backgroundColor: isDark ? "rgba(255, 255, 255, 0.05)" : "rgba(0, 0, 0, 0.04)",
                borderColor: isDark ? "rgba(255, 255, 255, 0.10)" : "rgba(0, 0, 0, 0.09)",
                color: isDark ? "rgba(255, 255, 255, 0.48)" : "rgba(0, 0, 0, 0.45)",
            };
        }
        return {
            backgroundColor: isDark ? "rgba(255, 255, 255, 0.06)" : "rgba(0, 0, 0, 0.035)",
            borderColor: isDark ? "rgba(255, 255, 255, 0.12)" : "rgba(0, 0, 0, 0.10)",
            color: isDark ? "#e5e5e5" : "#262626",
        };
    })();

    const PillIcon =
        badge.tone === "muted"
            ? EyeOff
            : badge.tone === "blue"
              ? UserCheck
              : badge.tone === "amber"
                ? UserMinus
                : Globe;

    const content = (
        <div className="w-[292px] space-y-2.5" onClick={(e) => e.stopPropagation()}>
            <SlidingTabs
                size="sm"
                className="w-full"
                value={mode}
                onChange={handleModeChange}
                items={[
                    { key: "all", label: "全员" },
                    { key: "allowlist", label: "指定人" },
                    { key: "hidden", label: "隐藏" },
                ]}
            />

            {mode === "hidden" ? (
                <div
                    className="flex flex-col items-center justify-center gap-1.5 rounded-lg py-6 text-xs"
                    style={{
                        backgroundColor: isDark ? "rgba(255,255,255,0.03)" : "rgba(0,0,0,0.025)",
                        color: isDark ? "rgba(255,255,255,0.52)" : "rgba(0,0,0,0.48)",
                    }}
                >
                    <EyeOff className="size-4 opacity-70" />
                    <span>全站隐藏</span>
                </div>
            ) : (
                <div className="space-y-2">
                    <div className="flex items-center gap-1.5">
                        <div
                            className="flex h-7 flex-1 items-center gap-1.5 rounded-md border px-2"
                            style={{
                                backgroundColor: isDark ? "rgba(255,255,255,0.04)" : "rgba(0,0,0,0.025)",
                                borderColor: isDark ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.10)",
                            }}
                        >
                            <Search className="size-3.5 shrink-0 opacity-45" />
                            <input
                                type="text"
                                value={keyword}
                                onChange={(e) => setKeyword(e.target.value)}
                                placeholder={mode === "all" ? "搜索要排除的用户" : "搜索可见用户"}
                                className="w-full bg-transparent text-xs outline-none placeholder:opacity-45"
                            />
                            {keyword ? (
                                <button
                                    type="button"
                                    className="cursor-pointer opacity-50 hover:opacity-100"
                                    onClick={() => setKeyword("")}
                                >
                                    <X className="size-3" />
                                </button>
                            ) : null}
                        </div>
                        {selectedIds.size > 0 ? (
                            <button
                                type="button"
                                onClick={() => setSelectedIds(new Set())}
                                className="h-7 shrink-0 cursor-pointer rounded-md px-2 text-[11px] opacity-65 transition hover:bg-black/5 hover:opacity-100 dark:hover:bg-white/10"
                            >
                                清空({selectedIds.size})
                            </button>
                        ) : null}
                    </div>

                    <div
                        className="max-h-52 space-y-0.5 overflow-y-auto rounded-lg border p-1"
                        style={{
                            borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)",
                            backgroundColor: isDark ? "rgba(255,255,255,0.02)" : "rgba(0,0,0,0.015)",
                        }}
                    >
                        {loadingUsers ? (
                            <div className="py-5 text-center text-xs opacity-45">加载用户中...</div>
                        ) : filteredUsers.length === 0 ? (
                            <div className="py-5 text-center text-xs opacity-45">
                                {selectableUsers.length === 0 ? "暂无普通用户" : "无匹配用户"}
                            </div>
                        ) : (
                            filteredUsers.map((user) => {
                                const checked = selectedIds.has(user.id);
                                const accentClass =
                                    mode === "allowlist"
                                        ? checked
                                            ? "bg-blue-500 border-blue-500 text-white"
                                            : "border-neutral-400/50 dark:border-neutral-600"
                                        : checked
                                          ? "bg-amber-500 border-amber-500 text-white"
                                          : "border-neutral-400/50 dark:border-neutral-600";
                                return (
                                    <button
                                        key={user.id}
                                        type="button"
                                        onClick={() => toggleUser(user.id)}
                                        className={cn(
                                            "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
                                            checked
                                                ? mode === "allowlist"
                                                    ? "bg-blue-500/10"
                                                    : "bg-amber-500/10"
                                                : "hover:bg-black/[0.04] dark:hover:bg-white/[0.05]",
                                        )}
                                    >
                                        <span
                                            className={cn(
                                                "flex size-4 shrink-0 items-center justify-center rounded border transition-colors",
                                                accentClass,
                                            )}
                                        >
                                            {checked ? <Check className="size-2.5 stroke-[3]" /> : null}
                                        </span>
                                        <span className="min-w-0 flex-1 truncate text-xs font-medium">
                                            {user.displayName || user.username}
                                            {user.displayName && user.displayName !== user.username ? (
                                                <span className="ml-1 font-normal opacity-45">@{user.username}</span>
                                            ) : null}
                                        </span>
                                        {checked ? (
                                            <span
                                                className={cn(
                                                    "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium",
                                                    mode === "allowlist"
                                                        ? "bg-blue-500/15 text-blue-600 dark:text-blue-300"
                                                        : "bg-amber-500/15 text-amber-700 dark:text-amber-300",
                                                )}
                                            >
                                                {mode === "allowlist" ? "可见" : "禁用"}
                                            </span>
                                        ) : null}
                                    </button>
                                );
                            })
                        )}
                    </div>
                </div>
            )}

            <div className="flex items-center justify-end gap-1.5 pt-1">
                <SurfaceButton
                    size="sm"
                    className="!h-7 !px-2.5 text-xs"
                    disabled={submitting}
                    onClick={() => setOpen(false)}
                >
                    取消
                </SurfaceButton>
                <SurfaceButton
                    size="sm"
                    variant="primary"
                    className="!h-7 !px-3 text-xs"
                    disabled={!dirty || submitting || saving}
                    onClick={() => void handleSave()}
                >
                    {submitting ? "保存中..." : "保存"}
                </SurfaceButton>
            </div>
        </div>
    );

    const trigger = (
        <button
            type="button"
            disabled={saving}
            onClick={(e) => e.stopPropagation()}
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            style={pillStyle}
        >
            <PillIcon className="size-3 shrink-0" />
            <span>{badge.label}</span>
        </button>
    );

    return (
        <Popover
            open={open}
            onOpenChange={setOpen}
            trigger="click"
            placement="bottomRight"
            content={content}
            zIndex={1450}
            destroyOnHidden
        >
            {tooltipText && !open ? (
                <Tooltip title={tooltipText} placement="top" zIndex={1460}>
                    {trigger}
                </Tooltip>
            ) : (
                trigger
            )}
        </Popover>
    );
}
