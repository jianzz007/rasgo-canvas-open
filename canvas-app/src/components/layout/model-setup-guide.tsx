import { Modal } from "antd";
import { ArrowRight, BookOpen, Bot, Check, Copy, KeyRound, Layers, Plus, Sparkles, X } from "lucide-react";
import { useState } from "react";

import { BUILTIN_CHANNEL_IDS, GATEWAY_CHANNEL_ID, useConfigStore } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { SurfaceButton } from "@/components/ui/surface-controls";

export function useHasConfiguredModel(): boolean {
    return useConfigStore((state) =>
        state.config.channels.some(
            (ch) =>
                !BUILTIN_CHANNEL_IDS.has(ch.id) &&
                ch.id !== GATEWAY_CHANNEL_ID &&
                Boolean(ch.baseUrl?.trim() && ch.apiKey?.trim() && ch.models?.length > 0),
        ),
    );
}

const STEPS = [
    {
        num: "1",
        title: "选择协议预设",
        desc: "在「渠道」页点击新增，一键套用 OpenAI / Google Gemini / 火山方舟 Ark 预设",
        icon: Layers,
    },
    {
        num: "2",
        title: "填入 API Key",
        desc: "输入你自己的密钥，密钥仅保存在本机浏览器与本地服务中",
        icon: KeyRound,
    },
    {
        num: "3",
        title: "添加模型并保存",
        desc: "选择或输入生图 / 生视频 / 对话模型名，保存后即可在画布与工具中直接调用",
        icon: Sparkles,
    },
] as const;

export function ModelSetupSteps({ onAdd, compact = false }: { onAdd?: () => void; compact?: boolean }) {
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const cardBg = isDark ? "rgba(255,255,255,0.035)" : "rgba(0,0,0,0.025)";
    const cardBorder = isDark ? "1px solid rgba(255,255,255,0.08)" : "1px solid rgba(0,0,0,0.07)";
    const badgeBg = isDark ? "#f5f5f5" : "#171717";
    const badgeColor = isDark ? "#171717" : "#fafafa";

    return (
        <div className={compact ? "space-y-2.5" : "space-y-4"}>
            <div className={`grid gap-2.5 ${compact ? "grid-cols-1" : "sm:grid-cols-3"}`}>
                {STEPS.map((step) => {
                    const Icon = step.icon;
                    return (
                        <div
                            key={step.num}
                            className="rounded-[10px] p-3 text-left"
                            style={{ backgroundColor: cardBg, border: cardBorder }}
                        >
                            <div className="mb-2 flex items-center gap-2">
                                <span
                                    className="grid size-5 shrink-0 place-items-center rounded-full text-[11px] font-semibold leading-none"
                                    style={{ backgroundColor: badgeBg, color: badgeColor }}
                                >
                                    {step.num}
                                </span>
                                <span className="text-xs font-semibold">{step.title}</span>
                                <Icon className="ml-auto size-3.5 opacity-45" />
                            </div>
                            <p className="m-0 text-[11.5px] leading-relaxed text-neutral-500 dark:text-neutral-400">
                                {step.desc}
                            </p>
                        </div>
                    );
                })}
            </div>
            {onAdd ? (
                <div className="flex items-center justify-center gap-2">
                    <SurfaceButton variant="primary" size="sm" onClick={onAdd}>
                        <Plus className="size-3.5" />
                        <span>新增渠道</span>
                    </SurfaceButton>
                </div>
            ) : null}
        </div>
    );
}

export function ModelSetupBanner({ floating = false }: { floating?: boolean }) {
    const hasModel = useHasConfiguredModel();
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const [dismissed, setDismissed] = useState(false);
    const [guideOpen, setGuideOpen] = useState(false);

    if (hasModel || dismissed) return null;

    const surfaceStyle = {
        backgroundColor: isDark ? "rgba(24,25,30,0.92)" : "rgba(255,255,255,0.94)",
        border: isDark ? "1px solid rgba(251,191,36,0.28)" : "1px solid rgba(217,119,6,0.26)",
        color: isDark ? "#f5f5f5" : "#171717",
    } as const;

    const bar = (
        <div
            className={`flex flex-wrap items-center justify-between gap-2 rounded-[10px] px-3 py-2 text-xs backdrop-blur-md ${
                floating ? "shadow-sm" : ""
            }`}
            style={surfaceStyle}
        >
            <div className="flex min-w-0 items-center gap-2">
                <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: isDark ? "#fbbf24" : "#d97706" }}
                />
                <span className="truncate font-medium">
                    尚未配置模型渠道 · 添加 OpenAI / Gemini / 火山方舟 API Key 即可开始生成
                </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
                <SurfaceButton size="sm" variant="ghost" onClick={() => setGuideOpen(true)}>
                    <BookOpen className="size-3.5" />
                    <span>配置教程</span>
                </SurfaceButton>
                <SurfaceButton
                    size="sm"
                    variant="primary"
                    onClick={() => openConfigDialog(false, "channels")}
                >
                    <span>去配置</span>
                    <ArrowRight className="size-3.5" />
                </SurfaceButton>
                <button
                    type="button"
                    aria-label="关闭提示"
                    onClick={() => setDismissed(true)}
                    className="ml-0.5 grid size-6 cursor-pointer place-items-center rounded-md text-neutral-400 transition hover:bg-black/5 hover:text-neutral-600 dark:hover:bg-white/10 dark:hover:text-neutral-200"
                >
                    <X className="size-3.5" />
                </button>
            </div>
        </div>
    );

    return (
        <>
            {floating ? (
                <div className="pointer-events-none fixed inset-x-0 top-[62px] z-30 flex justify-center px-3">
                    <div className="pointer-events-auto max-w-[740px]">{bar}</div>
                </div>
            ) : (
                <div className="shrink-0 px-3 pt-3 @[640px]/wb:px-4 @[640px]/wb:pt-4">{bar}</div>
            )}
            <Modal
                title="3 步配置模型渠道"
                open={guideOpen}
                onCancel={() => setGuideOpen(false)}
                footer={null}
                width={620}
                centered
            >
                <div className="pt-2">
                    <ModelSetupSteps
                        onAdd={() => {
                            setGuideOpen(false);
                            openConfigDialog(false, "channels");
                        }}
                    />
                    <div className="mt-3 rounded-[8px] px-3 py-2 text-[11.5px] text-neutral-500 dark:text-neutral-400" style={{ backgroundColor: isDark ? "rgba(255,255,255,0.03)" : "rgba(0,0,0,0.025)" }}>
                        支持任何 OpenAI 兼容接口、Google Gemini 官方接口及火山方舟（Ark）。配置后此提示会自动消失。
                    </div>
                </div>
            </Modal>
        </>
    );
}

const LOCAL_TOOL_GUIDES = {
    matting: {
        title: "本地抠图引擎（BiRefNet / RMBG-2.0）安装指引",
        summary: "抠图依赖本机独立 Python 环境与模型权重（可选功能，不影响云端生图）。",
        steps: [
            { num: "1", title: "准备目录", desc: "将抠图服务目录放到仓库上级 tools/matting/，或在 .env 设置 MATTING_DIR=/你的路径。" },
            { num: "2", title: "放入权重", desc: "在 models/ 下放置 BiRefNet-lucida.safetensors 或 BiRefNet-rmbg2.safetensors（FeyNoBg 放 models/FeyNoBg/model.safetensors）。" },
            { num: "3", title: "启动或连接", desc: "保留 venv/ 自动按需拉起，或设 MATTING_SERVICE_URL=http://127.0.0.1:3235 直连已运行服务。" },
        ],
        envTip: "完整目录结构与环境变量速查见仓库根目录 LOCAL_MODELS.md",
        agentPrompt: `请帮我为当前 Rasgo Canvas（Open Edition）部署本地 AI 抠图引擎：
1. 阅读仓库根目录的 LOCAL_MODELS.md 和 server/matting.js，确认目录约定（默认上级 tools/matting/ 或通过 .env 的 MATTING_DIR 指定）。
2. 检查本机操作系统、Python 版本和 GPU（NVIDIA/CUDA/显存），给出最合适的方案（BiRefNet-lucida 或 RMBG-2.0；若无独立 GPU 请如实提示）。
3. 创建独立 venv、安装所需依赖、准备 matting_server.py 和对应模型权重到 models/（注意遵守各自开源协议，下载大文件前先向我确认）。
4. 如需自定义路径，写入 .env 的 MATTING_DIR（或 MATTING_SERVICE_URL），不要改动主程序代码。
5. 启动后验证 GET /api/v1/images/matting/models 返回对应模型 ready: true，并汇报结果与用法。`,
    },
    upscale: {
        title: "本地超分引擎（Real-ESRGAN / HAT / OSEDiff）安装指引",
        summary: "超分为本机离线增强功能，推荐小白优先使用免 Python 的 Real-ESRGAN 便携版。",
        steps: [
            { num: "1", title: "下载便携版", desc: "下载 realesrgan-ncnn-vulkan 便携包，解压到仓库上级 tools/realesrgan-ncnn-vulkan/。" },
            { num: "2", title: "或指定路径", desc: "不想放默认目录时，在 .env 中设置 REALESRGAN_DIR=/你的路径（无需 Python / CUDA）。" },
            { num: "3", title: "进阶模型（可选）", desc: "HAT / OSEDiff / AdcSR 按需放入 tools/ 下或通过 *_SERVICE_URL 连接对应 GPU 服务。" },
        ],
        envTip: "视频合成所需的 FFmpeg 可运行 node scripts/ensure-ffmpeg.cjs 自动安装，详见 LOCAL_MODELS.md",
        agentPrompt: `请帮我为当前 Rasgo Canvas（Open Edition）部署本地 AI 超分引擎（推荐优先装免 Python 的 Real-ESRGAN 便携版）：
1. 阅读仓库根目录的 LOCAL_MODELS.md 和 server/upscale.js，确认目录约定（默认上级 tools/realesrgan-ncnn-vulkan/ 或通过 .env 的 REALESRGAN_DIR 指定）。
2. 检测本机操作系统与 GPU，下载对应平台的官方 realesrgan-ncnn-vulkan 便携包并解压到 tools/realesrgan-ncnn-vulkan/（确保含可执行文件与 models/）。
3. 如本机同时缺少 FFmpeg，顺手运行 node scripts/ensure-ffmpeg.cjs 安装。
4. 如需自定义路径，写入 .env 的 REALESRGAN_DIR，不要改动主程序代码。
5. 启动或重启服务后验证 GET /api/v1/images/upscale/models 返回 available: true，并汇报结果。`,
    },
} as const;

export function LocalToolSetupGuide({ kind, compact = false }: { kind: "matting" | "upscale"; compact?: boolean }) {
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const [open, setOpen] = useState(false);
    const [copied, setCopied] = useState(false);
    const meta = LOCAL_TOOL_GUIDES[kind];
    const cardBg = isDark ? "rgba(255,255,255,0.035)" : "rgba(0,0,0,0.025)";
    const cardBorder = isDark ? "1px solid rgba(255,255,255,0.08)" : "1px solid rgba(0,0,0,0.07)";

    const copyAgentPrompt = async () => {
        try {
            await navigator.clipboard.writeText(meta.agentPrompt);
        } catch {
            const ta = document.createElement("textarea");
            ta.value = meta.agentPrompt;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            document.execCommand("copy");
            document.body.removeChild(ta);
        }
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2000);
    };

    return (
        <>
            {compact ? (
                <button
                    type="button"
                    onClick={() => setOpen(true)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[11px] font-medium opacity-60 transition hover:opacity-100"
                    style={{ color: isDark ? "#e5e5e5" : "#404040" }}
                >
                    <BookOpen className="size-3" />
                    <span>本地教程</span>
                </button>
            ) : (
                <button
                    type="button"
                    onClick={() => setOpen(true)}
                    className="mt-1 inline-flex cursor-pointer items-center gap-1 rounded-[7px] px-2 py-1 text-[11.5px] font-medium transition hover:opacity-90"
                    style={{
                        backgroundColor: isDark ? "rgba(251,191,36,0.12)" : "rgba(217,119,6,0.10)",
                        color: isDark ? "#fbbf24" : "#b45309",
                    }}
                >
                    <BookOpen className="size-3.5" />
                    <span>查看本地安装教程</span>
                </button>
            )}
            <Modal
                title={meta.title}
                open={open}
                onCancel={() => setOpen(false)}
                footer={null}
                width={580}
                centered
            >
                <div className="space-y-3 pt-1">
                    <p className="m-0 text-xs text-neutral-500 dark:text-neutral-400">{meta.summary}</p>
                    <div
                        className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] px-3 py-2.5"
                        style={{ backgroundColor: cardBg, border: cardBorder }}
                    >
                        <div className="flex min-w-0 items-center gap-2">
                            <Bot className="size-4 shrink-0 opacity-75" />
                            <div className="min-w-0">
                                <div className="text-xs font-semibold">让 AI Agent 帮你自动部署</div>
                                <div className="text-[11px] text-neutral-500 dark:text-neutral-400">
                                    复制指令发给 Claude Code / Codex / Cursor / Trae
                                </div>
                            </div>
                        </div>
                        <SurfaceButton variant="primary" size="sm" onClick={() => void copyAgentPrompt()}>
                            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                            <span>{copied ? "已复制" : "复制给 Agent 部署"}</span>
                        </SurfaceButton>
                    </div>
                    <div className="space-y-2">
                        {meta.steps.map((step) => (
                            <div
                                key={step.num}
                                className="rounded-[10px] p-3"
                                style={{ backgroundColor: cardBg, border: cardBorder }}
                            >
                                <div className="flex items-center gap-2">
                                    <span
                                        className="grid size-5 shrink-0 place-items-center rounded-full text-[11px] font-semibold leading-none"
                                        style={{
                                            backgroundColor: isDark ? "#f5f5f5" : "#171717",
                                            color: isDark ? "#171717" : "#fafafa",
                                        }}
                                    >
                                        {step.num}
                                    </span>
                                    <span className="text-xs font-semibold">{step.title}</span>
                                </div>
                                <p className="mb-0 mt-1.5 pl-7 text-[11.5px] leading-relaxed text-neutral-500 dark:text-neutral-400">
                                    {step.desc}
                                </p>
                            </div>
                        ))}
                    </div>
                    <div
                        className="rounded-[8px] px-3 py-2 text-[11.5px] text-neutral-500 dark:text-neutral-400"
                        style={{ backgroundColor: cardBg }}
                    >
                        {meta.envTip}
                    </div>
                </div>
            </Modal>
        </>
    );
}
