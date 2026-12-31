import type { ComponentProps } from "react";
import { Streamdown } from "streamdown";
import "streamdown/styles.css";

/**
 * Streamdown 懒加载入口（agent-chat-message.tsx、pages/skills/index.tsx 用 React.lazy 引入）。
 * default 必须是本模块里声明的普通函数组件：streamdown 导出的 Streamdown 是 React.memo 包装对象，
 * 直接 `export { Streamdown as default }` 时 lazy 拿到的是 memo 对象 / 转出绑定，测试版实测触发 React #306（2026-12-09）。
 */
export default function LazyStreamdown(props: ComponentProps<typeof Streamdown>) {
    return <Streamdown {...props} />;
}
