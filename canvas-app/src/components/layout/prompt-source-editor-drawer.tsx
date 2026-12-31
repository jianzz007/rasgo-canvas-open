import { App, Collapse, Drawer, Input, Switch } from "antd";
import { CheckCircle2, Play } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { SurfaceButton } from "@/components/ui/surface-controls";
import type { PromptSource } from "@/services/api/prompt-source-presets";
import { runPromptSource } from "@/services/api/prompt-source-runtime";
import { useThemeStore } from "@/stores/use-theme-store";

export function PromptSourceEditorDrawer({ open, source, onSave, onClose }: { open: boolean; source: PromptSource | null; onSave: (source: PromptSource) => void; onClose: () => void }) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const [draft, setDraft] = useState<PromptSource | null>(source);
    const [testing, setTesting] = useState(false);
    const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

    useEffect(() => {
        if (open && source) {
            setDraft(source);
            setTestResult(null);
        }
    }, [open, source]);

    if (!draft) return null;

    const patch = (value: Partial<PromptSource>) => {
        setDraft((current) => (current ? { ...current, ...value } : current));
        if ("url" in value) setTestResult(null);
    };

    const handleTestFetch = async () => {
        const url = draft.url.trim();
        if (!isValidSourceUrl(url)) {
            message.warning(t("config.promptSources.editor.invalidUrl"));
            return;
        }
        setTesting(true);
        setTestResult(null);
        try {
            const items = await runPromptSource({ ...draft, name: draft.name.trim() || "测试源", url, builtIn: false });
            setTestResult({ ok: true, text: `拉取成功，共解析 ${items.length} 条提示词` });
        } catch (error) {
            setTestResult({ ok: false, text: error instanceof Error ? error.message : "拉取失败" });
        } finally {
            setTesting(false);
        }
    };

    const save = () => {
        const name = draft.name.trim();
        const url = draft.url.trim();
        if (!name) return message.warning(t("config.promptSources.editor.nameRequired"));
        if (!isValidSourceUrl(url)) return message.warning(t("config.promptSources.editor.invalidUrl"));
        if (draft.homepage.trim() && !isValidSourceUrl(draft.homepage.trim())) return message.warning(t("config.promptSources.editor.invalidHomepage"));
        onSave({ ...draft, name, url, homepage: draft.homepage.trim(), builtIn: false });
        onClose();
    };

    const cardSurfaceStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.025)" : "rgba(0, 0, 0, 0.018)",
        border: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid rgba(0, 0, 0, 0.07)",
    } as const;

    return (
        <Drawer
            open={open}
            width="min(540px, 100vw)"
            title={t(source?.name ? "config.promptSources.editor.editTitle" : "config.promptSources.editor.addTitle")}
            onClose={onClose}
            styles={{ body: { paddingTop: 16 } }}
            extra={
                <div className="flex items-center gap-2">
                    <SurfaceButton size="sm" onClick={onClose}>
                        {t("common.cancel")}
                    </SurfaceButton>
                    <SurfaceButton variant="primary" size="sm" onClick={save}>
                        {t("common.save")}
                    </SurfaceButton>
                </div>
            }
        >
            <div className="space-y-4">
                <label className="block">
                    <span className="mb-1.5 block text-xs font-medium text-neutral-500">{t("config.promptSources.editor.name")}</span>
                    <Input value={draft.name} onChange={(event) => patch({ name: event.target.value })} placeholder={t("config.promptSources.editor.namePlaceholder")} />
                </label>

                <div>
                    <div className="mb-1.5 flex items-center justify-between">
                        <span className="text-xs font-medium text-neutral-500">JSON URL</span>
                        <SurfaceButton size="sm" className="!h-6 !px-2 text-[11px]" disabled={testing} onClick={() => void handleTestFetch()}>
                            <Play className="size-3" />
                            <span>{testing ? "测试中..." : "测试拉取"}</span>
                        </SurfaceButton>
                    </div>
                    <Input value={draft.url} onChange={(event) => patch({ url: event.target.value })} placeholder="https://example.com/prompts.json" />
                    {testResult ? (
                        <div
                            className="mt-1.5 flex items-center gap-1.5 text-xs"
                            style={{ color: testResult.ok ? (isDark ? "#4ade80" : "#16a34a") : isDark ? "#f87171" : "#dc2626" }}
                        >
                            {testResult.ok ? <CheckCircle2 className="size-3.5 shrink-0" /> : null}
                            <span>{testResult.text}</span>
                        </div>
                    ) : null}
                </div>

                <label className="block">
                    <span className="mb-1.5 block text-xs font-medium text-neutral-500">{t("config.promptSources.editor.homepage")}</span>
                    <Input value={draft.homepage} onChange={(event) => patch({ homepage: event.target.value })} placeholder="https://example.com" />
                </label>

                <div className="flex items-center justify-between rounded-[10px] px-3.5 py-2.5" style={cardSurfaceStyle}>
                    <span className="text-[13px] font-medium">{t("config.promptSources.editor.enabled")}</span>
                    <Switch size="small" checked={draft.enabled} onChange={(enabled) => patch({ enabled })} />
                </div>

                <Collapse
                    items={[
                        {
                            key: "format",
                            label: <span className="text-xs font-medium">{t("config.promptSources.editor.jsonFormat")}</span>,
                            children: (
                                <pre
                                    className="m-0 overflow-x-auto rounded-[8px] p-3 font-mono text-xs leading-5"
                                    style={{
                                        backgroundColor: isDark ? "rgba(255,255,255,0.04)" : "rgba(0,0,0,0.03)",
                                        color: isDark ? "#d4d4d4" : "#525252",
                                    }}
                                >{`[
  {
    "id": "product-photo-1",
    "title": "Product photo",
    "prompt": "Generate a professional product photo on a white background",
    "description": "",
    "coverUrl": "",
    "referenceImageUrls": [],
    "tags": ["product", "photography"]
  }
]`}</pre>
                            ),
                        },
                    ]}
                />
            </div>
        </Drawer>
    );
}

function isValidSourceUrl(value: string) {
    if (value.startsWith("/")) return value.length > 1;
    try {
        return ["http:", "https:"].includes(new URL(value).protocol);
    } catch {
        return false;
    }
}
