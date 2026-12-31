import { useState } from "react";
import { Switch } from "antd";

import { PROMPTS_HIDE_SENSITIVE_EVENT, PROMPTS_HIDE_SENSITIVE_KEY } from "@/lib/image-safety";

/** 「隐藏敏感内容」开关（设置 · 提示词来源 Tab 顶部）。localStorage 存本机，提示词页经事件实时同步。 */
export function PromptsHideSensitiveSwitch() {
    const [checked, setChecked] = useState(() => localStorage.getItem(PROMPTS_HIDE_SENSITIVE_KEY) !== "0");
    return (
        <Switch
            checked={checked}
            onChange={(value) => {
                setChecked(value);
                const stored = value ? "1" : "0";
                localStorage.setItem(PROMPTS_HIDE_SENSITIVE_KEY, stored);
                // storage 事件不会在写入方文档触发，同文档页面（/prompts 独立路由）靠这个事件同步
                window.dispatchEvent(new CustomEvent(PROMPTS_HIDE_SENSITIVE_EVENT, { detail: stored }));
            }}
        />
    );
}
