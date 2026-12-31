import { useCallback, useEffect, useState } from "react";
import { Modal, Input, Button, Spin, Empty, message } from "antd";
import { Coins, Gift, History, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import { CreditSymbol } from "@/constant/credits";
import { parseUserFeatures } from "@/services/api/auth";
import { fetchCreditLedger, fetchCredits, redeemCreditCode, type CreditBalance, type CreditLedgerItem } from "@/services/api/credits";
import { useConfigStore, type ModelChannel } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";

// 与公告/工作流模板弹窗同一套主色，避免再造一套视觉
const ACCENT_SOLID = "rgba(120,119,198,0.9)";
const ACCENT_SOFT = "rgba(120,119,198,0.12)";
const DIVIDER = "rgba(128,128,128,0.2)";
const GREEN = "#16a34a";
const RED = "#dc2626";

/** 流水状态 → 中文与配色。三态与 server/credits.js 的 CHECK 约束一一对应。 */
const STATUS_META: Record<string, { label: string; tone: string }> = {
    settled: { label: "已结算", tone: "opacity-70" },
    frozen: { label: "冻结中", tone: "text-amber-600" },
    refunded: { label: "已退回", tone: "text-neutral-500" },
};

function formatTime(ms: number) {
    const date = new Date(Number(ms) || 0);
    if (Number.isNaN(date.getTime())) return "";
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function stripChannelRef(raw: string): string {
    let body = (raw || "").trim();
    const sep = body.indexOf("::");
    if (sep > 0) body = body.slice(sep + 2).trim();
    const paren = body.lastIndexOf("（");
    if (paren > 0 && body.endsWith("）")) body = body.slice(0, paren).trim();
    const at = body.lastIndexOf("@");
    if (at > 0) body = body.slice(0, at).trim();
    return body;
}

function resolveClientModelLabel(item: CreditLedgerItem, channels: ModelChannel[]): string {
    const serverLabel = (item.modelLabel || "").trim();
    const raw = (item.model || "").trim();
    const base = stripChannelRef(raw);
    // 若服务端已解析出不同于原模型 ID 的自定义名，直接使用
    if (serverLabel && serverLabel !== base && serverLabel !== raw) return serverLabel;
    // 兜底：查本地渠道配置（覆盖用户个人渠道自定义名或旧服务端）
    if (base) {
        const lower = base.toLowerCase();
        for (const channel of channels) {
            for (const m of channel.models || []) {
                const name = stripChannelRef(m.name).toLowerCase();
                if (name === lower && m.label?.trim()) {
                    return m.label.trim();
                }
            }
        }
    }
    return serverLabel || base || raw || "生成";
}

/**
 * 积分面板（2026-11-13 一期）：余额 + 兑换码 + 消耗明细。
 *
 * 打开时并行拉余额与流水；兑换成功后刷新两者（余额会变、流水会多一条）。
 * 流水里的金额正负用颜色区分：加分绿、扣分红 —— 一眼能看出这行是充还是花。
 */
export function CreditsPanel({ open, onClose, onBalanceChange }: { open: boolean; onClose: () => void; onBalanceChange?: (balance: number) => void }) {
    const { t } = useTranslation();
    const [balance, setBalance] = useState<CreditBalance>({ balance: 0, frozen: 0 });
    const [ledger, setLedger] = useState<CreditLedgerItem[]>([]);
    const [loading, setLoading] = useState(false);
    const [code, setCode] = useState("");
    const [redeeming, setRedeeming] = useState(false);
    // 可兑换积分（2026-11-14）：管理员关掉 canRecharge 后这块**整块不渲染** ——
    // 看得见却点了报 403 是最差体验；与模型可见性同一口径（服务端 /api/credits/redeem 仍拒绝，兜底）。
    const currentUser = useUserStore((state) => state.user);
    const channels = useConfigStore((state) => state.config.channels);
    const canRecharge = parseUserFeatures(currentUser?.features ?? null).canRecharge;

    const reload = useCallback(async () => {
        setLoading(true);
        try {
            const [account, items] = await Promise.all([fetchCredits(), fetchCreditLedger(50)]);
            setBalance(account);
            setLedger(items);
            // 同步回 user store：顶栏 ⚡ 与两处头像下拉里的余额都读 user.credits，
            // 不回写的话「刚生完图/刚兑换，面板已是新数字、菜单还是旧的」。
            const store = useUserStore.getState();
            if (store.user) store.patchUser({ ...store.user, credits: account.balance });
            onBalanceChange?.(account.balance);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "积分信息加载失败");
        } finally {
            setLoading(false);
        }
    }, [onBalanceChange]);

    useEffect(() => {
        if (open) void reload();
    }, [open, reload]);

    const submitRedeem = async () => {
        const value = code.trim();
        if (!value) return;
        setRedeeming(true);
        try {
            const result = await redeemCreditCode(value);
            message.success(`已到账 ${result.amount} 分，当前 ${result.balance} 分`);
            setCode("");
            await reload();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "兑换失败");
        } finally {
            setRedeeming(false);
        }
    };

    return (
        <Modal
            title={
                <span className="flex items-center gap-2 text-base font-semibold">
                    <Coins className="size-4" style={{ color: ACCENT_SOLID }} />
                    积分
                </span>
            }
            open={open}
            onCancel={onClose}
            footer={null}
            width={560}
            centered
            destroyOnHidden
        >
            <div className="space-y-5 border-t pt-4" style={{ borderColor: DIVIDER }}>
                {/* 余额区 */}
                <div className="rounded-xl px-4 py-3" style={{ background: ACCENT_SOFT }}>
                    <div className="flex items-baseline gap-2">
                        <CreditSymbol className="text-lg leading-none" style={{ color: ACCENT_SOLID }} />
                        <span className="text-2xl font-semibold tabular-nums">{balance.balance.toLocaleString()}</span>
                        <span className="text-xs opacity-55">可用积分</span>
                    </div>
                    {balance.frozen > 0 ? (
                        <div className="mt-1 text-xs opacity-65">
                            冻结中 <span className="font-semibold tabular-nums">{balance.frozen}</span> 分（任务进行中，取消或失败会退回）
                        </div>
                    ) : null}
                </div>

                {/* 兑换码：仅 canRecharge 时出现（关掉就看不见，不是点了才 403） */}
                {canRecharge ? (
                <div className="space-y-2">
                    <div className="flex items-center gap-1.5 text-sm font-medium opacity-75">
                        <Gift className="size-3.5" />
                        兑换码
                    </div>
                    <div className="flex gap-2">
                        <Input
                            value={code}
                            onChange={(event) => setCode(event.target.value)}
                            onPressEnter={() => void submitRedeem()}
                            placeholder="输入兑换码"
                            disabled={redeeming}
                            allowClear
                            className="font-mono uppercase tracking-wider"
                        />
                        <Button type="primary" loading={redeeming} disabled={!code.trim()} onClick={() => void submitRedeem()}>
                            兑换
                        </Button>
                    </div>
                </div>
                ) : null}

                {/* 消耗明细 */}
                <div className="space-y-2">
                    <div className="flex items-center gap-1.5 text-sm font-medium opacity-75">
                        <History className="size-3.5" />
                        消耗明细
                    </div>
                    <div className="max-h-[42vh] overflow-y-auto rounded-lg border" style={{ borderColor: DIVIDER }}>
                        {loading ? (
                            <div className="flex items-center justify-center py-10 text-sm opacity-60">
                                <Spin indicator={<Loader2 className="size-4 animate-spin" />} />
                            </div>
                        ) : ledger.length === 0 ? (
                            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={<span className="text-xs opacity-55">还没有积分记录</span>} className="py-8" />
                        ) : (
                            <ul className="divide-y" style={{ borderColor: DIVIDER }}>
                                {ledger.map((item) => {
                                    const meta = STATUS_META[item.status] || { label: item.status, tone: "opacity-70" };
                                    // 符号语义（2026-11-13 修）：amount 恒为正数，**充还是花由 reason+status 决定**，
                                    // 不能只看 amount>0 —— 那样已结算的扣费也会显示绿色「+4」，一眼看全是加钱。
                                    //   入账（绿 +）：兑换码 / 管理员加分 / 任何 refunded（退回等于钱回来）
                                    //   出账（红 −）：生成类扣费且已结算（settled）
                                    //   冻结中：中性灰，不显示正负（钱还在悬着，既没花掉也没回来）
                                    const isTopUp = item.reason === "redeem" || item.reason === "grant" || item.reason === "admin-grant" || item.reason === "welcome" || item.status === "refunded";
                                    const isSpend = item.status === "settled" && !isTopUp;
                                    const sign = item.status === "frozen" ? "" : isTopUp ? "+" : isSpend ? "−" : "";
                                    const tone = item.status === "frozen" ? "opacity-55" : isTopUp ? GREEN : RED;
                                    return (
                                        <li key={item.id} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                                            <div className="min-w-0">
                                                <div className="truncate font-medium">{item.reason === "redeem" ? "兑换码充值" : item.reason === "welcome" ? "新用户赠送" : item.reason === "grant" ? "系统发放" : item.reason === "admin-grant" ? "管理员充值" : item.reason === "admin-deduct" ? "管理员扣减" : resolveClientModelLabel(item, channels)}</div>
                                                <div className={`mt-0.5 ${meta.tone}`}>
                                                    {formatTime(item.createdAt)} · {meta.label}
                                                </div>
                                            </div>
                                            <span className="shrink-0 font-semibold tabular-nums" style={{ color: tone }}>
                                                {sign}
                                                {item.amount}
                                            </span>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
                    </div>
                </div>
            </div>
        </Modal>
    );
}
