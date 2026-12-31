import { saveAs } from "file-saver";

import type { AgentChatItem, AgentEventLog } from "@/stores/use-agent-store";

/**
 * 读文档功能顺手项（2026-10-14 方案第 5 点）：当前对话导出 md，纯前端 Blob 下载。
 * 复用项目既有 file-saver 依赖（与 canvas-export.ts 等 8 处同源），零新增依赖。
 * 文档附件只导出占位行（不回填全文——内容在 store 的 docAttachments，且导出物应轻量）。
 */

/** 把当前线程的消息拼成 markdown 文本并触发下载。 */
export function exportThreadAsMarkdown(messages: AgentChatItem[], threadPreview: string) {
    const lines: string[] = [`# ${threadPreview || "Agent 对话"}`, ""];
    for (const item of messages) {
        if (item.role === "tool") {
            lines.push(`> 🔧 ${item.title}`);
            lines.push("");
            continue;
        }
        if (item.role === "error") {
            lines.push(`> ⚠️ ${item.title || ""}${item.text ? `\n> ${item.text.replace(/\n/g, "\n> ")}` : ""}`);
            lines.push("");
            continue;
        }
        if (item.role === "user" || item.role === "assistant") {
            const heading = item.role === "user" ? "## 🧑 用户" : "## 🤖 Agent";
            lines.push(heading);
            if (item.attachments?.length) {
                lines.push(`（附件：${item.attachments.map((attachment) => attachment.name || "图片").join("、")}）`);
            }
            lines.push(item.text || "");
            lines.push("");
        }
    }
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
    const safeName = (threadPreview || "agent-thread").replace(/[\\/:*?"<>|]/g, "_").slice(0, 40);
    saveAs(new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" }), `${safeName}-${stamp}.md`);
}

/**
 * 幻觉修复件⑥（取证落盘）：把事件日志 + 每条助手消息的 trace（声称闸门状态与实况）
 * 导出为 md 诊断文件——幻觉争议复盘的凭据，与日志页签「导出诊断」按钮配套。
 */
export function exportDiagnosticsAsMarkdown(
    logs: AgentEventLog[],
    messages: AgentChatItem[],
    context: { endpoint: string; connected: boolean; activity: string },
) {
    const lines: string[] = [
        `# Agent 诊断导出`,
        "",
        `- 时间：${new Date().toLocaleString()}`,
        `- 端点：${context.endpoint}（${context.connected ? "已连接" : "未连接"}）`,
        `- 状态：${context.activity}`,
        `- 事件日志 ${logs.length} 条 · 消息 ${messages.length} 条`,
        "",
        "## 事件日志",
        "",
    ];
    if (!logs.length) lines.push("（无）");
    for (const item of logs) {
        lines.push(`- \`${item.time}\` **${item.title}** ${item.text}`);
    }
    lines.push("", "## 助手消息取证（声称 vs 实况）", "");
    const traced = messages.filter((item) => item.role === "assistant" && item.trace);
    if (!traced.length) lines.push("（无 trace 记录）");
    for (const item of traced) {
        lines.push(`### ${item.title || "Agent"} · ${item.text.slice(0, 60).replace(/\n/g, " ")}${item.text.length > 60 ? "…" : ""}`);
        lines.push("", "```json", JSON.stringify(item.trace, null, 2), "```", "");
    }
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
    saveAs(new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" }), `agent-diagnostics-${stamp}.md`);
}
