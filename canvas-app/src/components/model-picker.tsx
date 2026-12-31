import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Cpu } from "lucide-react";
import { useTranslation } from "react-i18next";

import i18n from "@/i18n";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { findImageModelMeta } from "@/lib/image/image-model-spec";
import { findVideoModelMeta } from "@/lib/video/video-model-spec";
import { cn } from "@/lib/utils";
import { baseModelName, canvasModelsByCapability, decodeChannelModel, dedupeOptionsByLabel, GATEWAY_CHANNEL_ID, isBuiltinChannelModel, modelOptionLabel, modelOptionName, selectableModelsByCapability, type AiConfig, type ModelCapability } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { parseUserFeatures } from "@/services/api/auth";
import { getModelHealthByChannelSnapshot, getModelHealthSnapshot, MODEL_HEALTH_WINDOW, modelHealthKey, refreshModelHealth, resolveOptionModelHealth, subscribeModelHealth, type ModelHealthEntry } from "@/services/api/model-health";

type ModelPickerProps = {
    config: AiConfig;
    value?: string;
    /** 触发器只显示不带渠道后缀的模型名（首页创作卡用；画布节点面板保持原样式）。 */
    plainLabel?: boolean;
    onChange: (model: string) => void;
    capability?: ModelCapability;
    className?: string;
    fullWidth?: boolean;
    placeholder?: string;
    onMissingConfig?: () => void;
    /** 模型范围：all=全部自定义渠道（默认，隐藏内置）；builtin=自定义渠道优先 + 内置网关补位（画布节点用，同名模型以自定义渠道为准）。 */
    modelScope?: "all" | "builtin";
    /** 视觉形态：ghost=首页创作同款无描边幽灵胶囊（非 fullWidth 默认），outline=表单内带细描边（fullWidth 默认）。 */
    variant?: "ghost" | "outline";
    /** 只读（普通用户的偏好由管理员统一下发，不允许各自改）。 */
    disabled?: boolean;
};

export function ModelPicker({ config, value, onChange, capability, className, fullWidth = false, placeholder, onMissingConfig, modelScope = "all", disabled = false, plainLabel = false, variant }: ModelPickerProps) {
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const pickerId = useId();
    const [open, setOpen] = useState(false);
    const contentRef = useRef<HTMLDivElement | null>(null);
    const hoverCardRef = useRef<HTMLDivElement | null>(null);
    const [hoverCard, setHoverCard] = useState<{ model: string; title: string; description: string; top: number; left: number } | null>(null);
    const options = useMemo(
        () =>
            // 按**上游模型名**去重（2026-11-14 用户定稿）：同一个上游模型在列表里只出现一条，
            // 非 gatewayOnly 优先（普通网关协议链路更短；仅 gatewayOnly 提供的模型不会被丢）。
            // 去重键是 `baseModelName(modelOptionName())` 再剥厂商前缀，**不是显示文本** ——
            // 用显示文本比会漏合并（同名模型不同渠道的 label 可能不同）。详见 dedupeOptionsByLabel。
            // 不做任何人造后缀：用户明确说「我改模型名字的时候一定不会改重名」。
            dedupeOptionsByLabel(
                config,
                Array.from(
                    new Set([
                        ...(config.channelMode === "local" && !capability && modelScope === "all" ? [value] : []),
                        ...(modelScope === "builtin" ? canvasModelsByCapability(config, capability) : selectableModelsByCapability(config, capability)),
                    ]
                        .filter((model): model is string => Boolean(model))
                        .filter((model) => (modelScope === "builtin" ? Boolean(model) : !isBuiltinChannelModel(model)))),
                ),
            ),
        [capability, config, value, modelScope],
    );
    const current = value || "";
    // 空列表是否由「功能权限被关」造成（2026-11-13）：是则空态提示改成
    // 「管理员未为您开通…请联系管理员」，而不是「请先添加模型」——后者会让用户白折腾。
    const permissionDenied = useMemo(() => {
        if (options.length) return false;
        const me = useUserStore.getState().user;
        if (!me) return false;
        const features = parseUserFeatures(me.features);
        const localOff = features.localEngine === false;
        const cloudOff = features.cloudEngine === false;
        // 两种引擎都关 = 必然空，且用户自己补不了配置
        return localOff && cloudOff;
    }, [options.length]);
    // 选中值必须落在真实选项上：内置网关条目与同名直连条目在画布下拉里会去重（自定义渠道优先），
    // 而偏好/团队默认存的可能是网关值（gateway::模型名（渠道名））——值对不上任何选项时
    // 下拉既没有勾选、打开时高亮还落在第一项，看起来像「选的是第一个」
    //（2026-10-30 用户报障：只有音频对，音频默认指向 local-comfyui 不经过去重）。
    // 网关条目与同名直连条目是同一个上游（见 canvasModelsByCapability 注释），按展示名对齐到等价选项。
    // ⚠️ 这里用单值版 modelOptionLabel 对齐：列表已按**上游模型名**去重（不是显示文本），
    // 用单值取显示名即可，不要拿列表级结果做等价判断。
    const selectValue = useMemo(() => {
        if (options.includes(current)) return current;
        if (!current) return current;
        const currentLabel = modelOptionLabel(config, current);
        const matched = options.find((option) => modelOptionLabel(config, option) === currentLabel);
        if (matched) return matched;
        // 走到这里说明**当前值被 features 过滤掉了**（如管理员关了本地引擎，配置里还存着 qwen）。
        // 打一条日志方便排查「我的模型怎么变了」——用户看不到控制台，运维/客服能查。
        // 回退目标必须是 options 里的条目，所以它天然也过了 features 过滤（不会「本地被关又回退到另一个本地」）。
        if (typeof console !== "undefined") {
            console.warn(`[model-visibility] 当前选择的模型不可用（可能被功能权限过滤）：${current}；可选 ${options.length} 个`);
        }
        return current;
    }, [options, current, config]);
    const pickerPlaceholder = placeholder || t("settingsPanels.model.select");
    // 模型近期成功率：覆盖生图 / 生视频 / 对话文本 / 音频模型；打开下拉时拉取（15 秒缓存）。
    const showHealth = capability === "image" || capability === "video" || capability === "text" || capability === "audio";
    const health = useSyncExternalStore(subscribeModelHealth, getModelHealthSnapshot, getModelHealthSnapshot);
    const healthByChannel = useSyncExternalStore(subscribeModelHealth, getModelHealthByChannelSnapshot, getModelHealthByChannelSnapshot);
    const sharedHealthKeys = useMemo(() => {
        const counts = new Map<string, number>();
        for (const opt of options) {
            const key = modelHealthKey(modelOptionName(opt));
            if (key) counts.set(key, (counts.get(key) || 0) + 1);
        }
        return new Set(Array.from(counts.entries()).filter(([, count]) => count > 1).map(([key]) => key));
    }, [options]);
    const healthEntryFor = (model: string): ModelHealthEntry | undefined => {
        if (!health) return undefined;
        const decoded = decodeChannelModel(model);
        const channel = decoded && decoded.channelId !== GATEWAY_CHANNEL_ID
            ? config.channels.find((item) => item.id === decoded.channelId)
            : null;
        const channelTags = channel ? [channel.name, channel.id] : [];
        const key = modelHealthKey(modelOptionName(model));
        return resolveOptionModelHealth(health, healthByChannel, modelOptionName(model), {
            channelTags,
            allowModelFallback: !sharedHealthKeys.has(key),
        });
    };
    useEffect(() => {
        if (open && showHealth) refreshModelHealth();
    }, [open, showHealth]);

    useEffect(() => {
        const closeOtherPicker = (event: Event) => {
            if ((event as CustomEvent<string>).detail !== pickerId) setOpen(false);
        };
        window.addEventListener("model-picker-open", closeOtherPicker);
        return () => window.removeEventListener("model-picker-open", closeOtherPicker);
    }, [pickerId]);

    useEffect(() => {
        if (!open) setHoverCard(null);
    }, [open]);

    useLayoutEffect(() => {
        if (!open || !hoverCard || !hoverCardRef.current) return;
        const height = hoverCardRef.current.offsetHeight;
        const maxTop = Math.max(12, window.innerHeight - 12 - height);
        if (hoverCard.top > maxTop) {
            setHoverCard((prev) => (prev && prev.top > maxTop ? { ...prev, top: maxTop } : prev));
        }
    }, [open, hoverCard]);

    const showHoverDescription = (model: string, target: HTMLElement | null) => {
        if (capability !== "video" && capability !== "image") {
            setHoverCard(null);
            return;
        }
        const desc = (capability === "image" ? findImageModelMeta(config.channels, model) : findVideoModelMeta(config.channels, model))?.description?.trim();
        if (!desc) {
            setHoverCard(null);
            return;
        }
        const menuRect = contentRef.current?.getBoundingClientRect();
        const itemRect = target?.getBoundingClientRect();
        if (!menuRect && !itemRect) return;
        const cardWidth = 264;
        const gap = 8;
        const anchorRight = menuRect ? menuRect.right : itemRect!.right;
        const anchorLeft = menuRect ? menuRect.left : itemRect!.left;
        const fitsRight = anchorRight + gap + cardWidth <= window.innerWidth - 12;
        const left = fitsRight ? anchorRight + gap : Math.max(12, anchorLeft - gap - cardWidth);
        const rawTop = itemRect ? itemRect.top : menuRect!.top;
        const top = Math.max(12, Math.min(rawTop, window.innerHeight - 180));
        setHoverCard({
            model,
            title: modelOptionLabel(config, model),
            description: desc,
            top,
            left,
        });
    };

    const resolvedVariant = variant ?? (fullWidth ? "outline" : "ghost");

    return (
        <Select
            open={open}
            value={selectValue}
            disabled={disabled}
            onOpenChange={(nextOpen) => {
                if (nextOpen && !options.length && config.channelMode === "local") onMissingConfig?.();
                if (nextOpen) window.dispatchEvent(new CustomEvent("model-picker-open", { detail: pickerId }));
                if (!nextOpen) setHoverCard(null);
                setOpen(nextOpen);
            }}
            onValueChange={onChange}
        >
            <SelectTrigger
                className={cn(
                    "canvas-composer-model-picker h-8 max-w-full text-sm font-normal transition-colors",
                    fullWidth ? "w-full min-w-0 justify-start" : "w-fit min-w-[9rem] justify-start",
                    resolvedVariant === "ghost"
                        ? "gap-1.5 rounded-full! border-transparent! bg-transparent! px-2.5 shadow-none! hover:bg-black/5! dark:hover:bg-white/10! data-[state=open]:bg-black/5! dark:data-[state=open]:bg-white/10! data-[state=open]:ring-2! data-[state=open]:ring-ring/20!"
                        : "gap-2 rounded-[8px] border border-input bg-transparent px-3 shadow-none hover:bg-black/[0.04] dark:bg-input/30 dark:hover:bg-input/50 data-[state=open]:border-ring data-[state=open]:ring-2 data-[state=open]:ring-ring/20",
                    className,
                )}
                onMouseDown={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
                title={current ? modelOptionLabel(config, current) : pickerPlaceholder}
            >
                <ModelIcon model={current} />
                {/* min-w-0 + truncate：文字只在自己的盒子里截断，不溢出到相邻控件上。
                    宽度由触发器保证（外层给 !min-w-[112px]，至少能露出若干字符），
                    这里再用 min-width 撑开只会让文字溢出盒子、压住后面的「auto·auto」
                    （2026-12-06 审查员实测：模型名 x=355–427 与 auto·auto x=378–445 重叠 49px）。 */}
                <span className="canvas-model-picker-text min-w-0 flex-1 truncate text-left">
                    {current ? (plainLabel ? shortModelLabel(config, current) : t("settingsPanels.model.current", { model: modelOptionLabel(config, current) })) : pickerPlaceholder}
                </span>
            </SelectTrigger>
            <SelectContent
                ref={contentRef}
                data-canvas-no-zoom
                // 宽度随内容自适应（2026-12-09 用户要求）：w-max 按最长一行撑开，
                // 下限 16rem 防挤、上限 30rem 且不超视口；超出上限的名字在行内截断、悬停看全名。
                className="z-[1200] w-max min-w-64 max-w-[min(30rem,calc(100vw-24px))] p-1"
                position="popper"
                align="start"
                side="bottom"
                sideOffset={6}
                collisionPadding={12}
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
                onMouseLeave={() => setHoverCard(null)}
            >
                {options.length ? (
                    options.map((model) => (
                        <SelectItem
                            key={model}
                            value={model}
                            textValue={modelOptionLabel(config, model)}
                            onMouseEnter={(event) => showHoverDescription(model, event.currentTarget)}
                            onFocus={(event) => showHoverDescription(model, event.currentTarget)}
                            // 带成功率指示的行：共享 SelectItem 默认 pr-8 给右侧勾选留位，未选中行那 32px 是空的，
                            // 点阵离右缘一大截（2026-12-09 用户截图）。这里只对本下拉收成 pr-2、隐藏默认勾选位（首个子 span）。
                            // 单选不画勾（用户 2026-12-09：不是多选，勾白占空间），选中项只靠常驻浅底高亮表示。
                            className={
                                showHealth
                                    ? "pr-2 data-[state=checked]:bg-accent/60 data-[state=checked]:font-medium [&>span:first-child]:hidden [&>span:last-child]:min-w-0 [&>span:last-child]:flex-1"
                                    : undefined
                            }
                        >
                            <ModelLabel config={config} model={model} showHealth={showHealth} healthEntry={showHealth ? healthEntryFor(model) : undefined} />
                        </SelectItem>
                    ))
                ) : (
                    <SelectItem value="__empty__" disabled>
                        {emptyModelLabel(config, capability, permissionDenied)}
                    </SelectItem>
                )}
            </SelectContent>
            {open && hoverCard && typeof document !== "undefined"
                ? createPortal(
                      <div
                          ref={hoverCardRef}
                          role="tooltip"
                          className="pointer-events-none fixed z-[1250] w-[264px] overflow-y-auto rounded-[10px] p-3"
                          style={{
                              top: hoverCard.top,
                              left: hoverCard.left,
                              maxHeight: "min(320px, calc(100vh - 24px))",
                              backgroundColor: isDark ? "#18191e" : "#ffffff",
                              border: isDark ? "1px solid rgba(236, 238, 242, 0.12)" : "1px solid rgba(0, 0, 0, 0.08)",
                              boxShadow: isDark
                                  ? "0 10px 28px -4px rgba(0, 0, 0, 0.55), 0 4px 10px -2px rgba(0, 0, 0, 0.4)"
                                  : "0 10px 28px -4px rgba(0, 0, 0, 0.12), 0 4px 10px -2px rgba(0, 0, 0, 0.06)",
                              color: isDark ? "#eceef2" : "#171717",
                          }}
                      >
                          <div
                              className="mb-2 flex items-center gap-1.5 pb-1.5"
                              style={{
                                  borderBottom: isDark ? "1px solid rgba(236, 238, 242, 0.08)" : "1px solid rgba(0, 0, 0, 0.06)",
                              }}
                          >
                              <ModelIcon model={hoverCard.model} />
                              <span
                                  className="min-w-0 truncate text-xs font-semibold"
                                  style={{ color: isDark ? "#eceef2" : "#171717" }}
                              >
                                  {hoverCard.title}
                              </span>
                          </div>
                          <div
                              className="whitespace-pre-line break-words text-xs leading-relaxed"
                              style={{ color: isDark ? "#a3a3a3" : "#525252" }}
                          >
                              {hoverCard.description}
                          </div>
                      </div>,
                      document.body,
                  )
                : null}
        </Select>
    );
}

/**
 * 首页创作卡触发器的短名：剥掉尾部「（渠道名）」后缀（`gpt-image-2.6-sunburst-4k（SR）` →
 * `gpt-image-2.6-sunburst-4k`）。下拉列表按**上游模型名**去重，同一个模型只会剩一条，
 * 所以短名在选择框里不会和别的选项撞车；完整名仍在触发器 `title` 和下拉项里。
 * 半角括号一并剥：管理员自填的 `label` 用的是 `(SR)` 这类写法。
 */
function shortModelLabel(config: AiConfig, value: string) {
    const label = modelOptionLabel(config, value);
    return baseModelName(label).replace(/\s*\(([^()]*)\)\s*$/, "").trim() || label;
}

function emptyModelLabel(config: AiConfig, capability?: ModelCapability, permissionDenied = false) {
    // 权限被关导致的「空」与「没配模型」是两回事，文案必须分开（2026-11-13）：
    // 前者是管理员决定的、用户自己补不了，说「请先添加模型」只会让人疑惑。
    if (permissionDenied) return i18n.t("settingsPanels.model.permissionDenied");
    const label = capability ? i18n.t(`settingsPanels.model.capabilities.${capability}`) : "";
    if (capability && config.models.length) return i18n.t("settingsPanels.model.assign", { capability: label });
    return config.models.length ? i18n.t("settingsPanels.model.noMatch", { capability: label }) : i18n.t("settingsPanels.model.addFirst");
}

/** 下拉项文本。`text` 由上层按整张列表算好（含重名消歧），这里只负责渲染。 */
/** 下拉项文本。 */
function ModelLabel({ config, model, showHealth, healthEntry }: { config: AiConfig; model: string; showHealth?: boolean; healthEntry?: ModelHealthEntry }) {
    return (
        <span className="flex w-full min-w-0 items-center gap-2">
            <ModelIcon model={model} />
            <span className="min-w-0 flex-1 truncate" title={modelOptionLabel(config, model)}>
                {modelOptionLabel(config, model)}
            </span>
            {showHealth ? <ModelHealthBadge entry={healthEntry} /> : null}
        </span>
    );
}

/**
 * 近期成功率指示（2026-12-09 用户口径）：圆点只有三种颜色 —— 绿=成功、红=失败、实心灰=空位（不足 10 次）。
 * 圆点从左到右＝从早到新。满 10 次显示 x/10；不足 10 次显示「N 次」、0 次显示「暂无」，
 * 不给分数（免得 3 次全成功显示成满分）。悬停给成功率百分比 + 最近一次失败多久前，不给失败原因。
 * 窄屏（<640px）去掉圆点只留文字。
 */
/** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前（悬停提示用，渲染时取当前时间）。 */
function relativeAgo(ts: number, english: boolean) {
    const minutes = Math.floor(Math.max(0, Date.now() - ts) / 60000);
    if (minutes < 1) return english ? "just now" : "刚刚";
    if (minutes < 60) return english ? `${minutes} min ago` : `${minutes} 分钟前`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return english ? `${hours} h ago` : `${hours} 小时前`;
    const days = Math.floor(hours / 24);
    return english ? `${days} d ago` : `${days} 天前`;
}

export function ModelHealthBadge({ entry }: { entry?: ModelHealthEntry }) {
    const english = (i18n.language || "").startsWith("en");
    const count = Math.min(MODEL_HEALTH_WINDOW, entry?.count ?? 0);
    const ok = entry?.ok ?? 0;
    const seq = entry?.seq ?? [];
    const offset = MODEL_HEALTH_WINDOW - count;
    const label = count === 0 ? (english ? "No data" : "暂无") : count < MODEL_HEALTH_WINDOW ? (english ? `${count} runs` : `${count} 次`) : `${ok}/${MODEL_HEALTH_WINDOW}`;
    const lastFailAt = entry?.lastFailAt ?? null;
    const failLine = lastFailAt
        ? english
            ? `Last failure: ${relativeAgo(lastFailAt, true)}`
            : `最近一次失败：${relativeAgo(lastFailAt, false)}`
        : english
          ? "No recent failures"
          : "近期无失败";
    const title =
        count === 0
            ? english
                ? "No recent generations"
                : "近期暂无生成记录"
            : (english
                  ? `Last ${count}: ${ok} succeeded (${Math.round((ok / count) * 100)}%)`
                  : `近 ${count} 次成功 ${ok} 次（${Math.round((ok / count) * 100)}%）`) +
              "\n" +
              failLine;
    return (
        <span title={title} className="ml-auto flex h-5 shrink-0 items-center gap-1.5 rounded-full border border-border px-1.5">
            <span className="flex items-center gap-0.5 max-sm:hidden">
                {Array.from({ length: MODEL_HEALTH_WINDOW }, (_, index) => {
                    const value = index < offset ? -1 : seq[index - offset];
                    const color = value === 1 ? "bg-emerald-500" : value === 0 ? "bg-red-500" : "bg-neutral-300 dark:bg-neutral-600";
                    return <i key={index} className={cn("block size-[5px] rounded-full", color)} />;
                })}
            </span>
            <span className="min-w-[30px] text-right text-[11px] tabular-nums text-muted-foreground">{label}</span>
        </span>
    );
}

export function ModelIcon({ model, className }: { model: string; className?: string }) {
    // 内置网关的模型值带「@渠道id」/「（渠道名）」后缀，图标按纯模型名匹配。
    const icon = resolveModelIcon(baseModelName(modelOptionName(model)));
    return icon ? <img src={icon} alt="" className={cn("size-4 shrink-0 dark:invert", className)} /> : <Cpu className={cn("size-4 shrink-0 opacity-70", className)} />;
}

function resolveModelIcon(model: string) {
    const name = model.toLowerCase();
    if (name.includes("claude") || name.includes("anthropic")) return "/icons/claude.svg";
    if (name.includes("gemini") || name.includes("google") || name.includes("veo") || name.includes("imagen") || name.includes("nano-banana") || /^nano\d/.test(name)) return "/icons/gemini.svg";
    if (name.includes("sora")) return "/icons/sora.svg";
    if (name.includes("gpt") || name.includes("openai")) return "/icons/openai.svg";
    if (name.includes("grok") || name.includes("xai")) return "/icons/grok.svg";
    if (name.includes("deepseek")) return "/icons/deepseek.svg";
    if (name.includes("glm") || name.includes("zhipu")) return "/icons/glm.svg";
    if (name.includes("kling")) return "/icons/kling.svg";
    if (name.includes("seedance") || name.includes("jimeng") || name.includes("dreamina")) return "/icons/jimeng.svg";
    if (name.includes("doubao") || name.includes("bytedance") || name.includes("seedaudio") || name.includes("volc")) return "/icons/bytedance.svg";
    if (name.includes("hailuo") || /^h3[_\-\s]?video/.test(name)) return "/icons/hailuo.svg";
    if (name.includes("minimax")) return "/icons/minimax.svg";
    if (name.includes("happywan") || /(^|[^a-z])wan[x\d_\-]/.test(name)) return "/icons/alibaba.svg";
    if (name.includes("qwen")) return "/icons/qwen.svg";
    if (name.includes("agnes")) return "/icons/agnes.svg";
    if (name.includes("vidu")) return "/icons/vidu.svg";
    if (name.includes("runway")) return "/icons/runway.svg";
    if (name.includes("luma")) return "/icons/luma.svg";
    return "";
}
