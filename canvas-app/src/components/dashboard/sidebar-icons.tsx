import { useId } from "react";

export type SidebarNavIconId = "create" | "image" | "video" | "studio" | "tools" | "prompts" | "skills" | "assets";

/**
 * 首页左侧菜单栏定制双态图标（方案 A 定稿）：
 * - 未选中：纯净线描（零内部灰底色，浅/深色下都利落通透）；
 * - 选中态：饱满实心剪影 + SVG <mask> 真透明镂空 + 专属切换微动效。
 */
export function SidebarNavIcon({
    id,
    active = false,
    size = 18,
}: {
    id: SidebarNavIconId;
    active?: boolean;
    size?: number;
}) {
    const uid = useId().replace(/:/g, "");
    const maskId = `sb-mask-${id}-${uid}`;
    const stateKey = active ? "active" : "idle";

    if (id === "create") {
        return (
            <svg
                key={stateKey}
                width={size}
                height={size}
                viewBox="0 0 24 24"
                fill="none"
                aria-hidden="true"
                className={active ? "sb-ico sb-ico-create-on" : "sb-ico"}
            >
                {active ? (
                    <>
                        <path
                            className="sb-part-main"
                            d="M10.4 3.2c.35-1.1 1.85-1.1 2.2 0l1.55 4.9c.15.46.51.82.97.97l4.9 1.55c1.1.35 1.1 1.85 0 2.2l-4.9 1.55c-.46.15-.82.51-.97.97l-1.55 4.9c-.35 1.1-1.85 1.1-2.2 0l-1.55-4.9a1.4 1.4 0 0 0-.97-.97l-4.9-1.55c-1.1-.35-1.1-1.85 0-2.2l4.9-1.55c.46-.15.82-.51.97-.97l1.55-4.9Z"
                            fill="currentColor"
                        />
                        <path
                            className="sb-part-spark"
                            d="M19.2 2.4c.16-.5.84-.5 1 0l.48 1.5c.07.22.24.39.46.46l1.5.48c.5.16.5.84 0 1l-1.5.48a.65.65 0 0 0-.46.46l-.48 1.5c-.16.5-.84.5-1 0l-.48-1.5a.65.65 0 0 0-.46-.46l-1.5-.48c-.5-.16-.5-.84 0-1l1.5-.48c.22-.07.39-.24.46-.46l.48-1.5Z"
                            fill="currentColor"
                            opacity="0.72"
                        />
                    </>
                ) : (
                    <>
                        <path
                            d="M11.5 3.6 13.3 9.2c.13.42.46.75.88.88l5.6 1.8-5.6 1.8c-.42.13-.75.46-.88.88L11.5 20.2l-1.8-5.6a1.3 1.3 0 0 0-.88-.88L3.2 11.9l5.6-1.8c.42-.13.75-.46.88-.88L11.5 3.6Z"
                            stroke="currentColor"
                            strokeWidth="1.65"
                            strokeLinejoin="round"
                        />
                        <path
                            d="M19.5 3.2v3.2M17.9 4.8h3.2"
                            stroke="currentColor"
                            strokeWidth="1.65"
                            strokeLinecap="round"
                        />
                    </>
                )}
            </svg>
        );
    }

    if (id === "studio") {
        // 成片工坊：场记板双态图标（未选中纯净线描，选中态实心剪影 + 镂空条纹）
        return (
            <svg
                key={stateKey}
                width={size}
                height={size}
                viewBox="0 0 24 24"
                fill="none"
                aria-hidden="true"
                className={active ? "sb-ico sb-ico-video-on" : "sb-ico"}
            >
                {active ? (
                    <>
                        <defs>
                            <mask id={maskId}>
                                <rect x="0" y="0" width="24" height="24" fill="white" />
                                <path d="M4.5 9.2h15v1.6h-15z" fill="black" />
                                <path d="m7.2 5.4 2.4 3.4M12.2 5.4l2.4 3.4M17 5.4l1.8 2.6" stroke="black" strokeWidth="1.6" strokeLinecap="round" />
                            </mask>
                        </defs>
                        <rect className="sb-part-main" x="3" y="4.5" width="18" height="15" rx="3.5" fill="currentColor" mask={`url(#${maskId})`} />
                    </>
                ) : (
                    <>
                        <rect x="3" y="4.5" width="18" height="15" rx="3.5" stroke="currentColor" strokeWidth="1.65" />
                        <path d="M3.6 9.4h16.8M7.2 4.8l2.2 4.6M12.2 4.8l2.2 4.6M17 4.8l2 4.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                    </>
                )}
            </svg>
        );
    }

    if (id === "image") {
        // 候选 1：构图星光框（圆角画框 + 居中饱满星芒）
        return (
            <svg
                key={stateKey}
                width={size}
                height={size}
                viewBox="0 0 24 24"
                fill="none"
                aria-hidden="true"
                className={active ? "sb-ico sb-ico-image-on" : "sb-ico"}
            >
                {active ? (
                    <>
                        <defs>
                            <mask id={maskId}>
                                <rect x="0" y="0" width="24" height="24" fill="white" />
                                <path
                                    className="sb-part-inner-spark"
                                    d="M12 6.8 13.35 10.65 17.2 12 13.35 13.35 12 17.2 10.65 13.35 6.8 12 10.65 10.65 12 6.8Z"
                                    fill="black"
                                />
                            </mask>
                        </defs>
                        <rect
                            className="sb-part-main"
                            x="2.5"
                            y="3.8"
                            width="19"
                            height="16.4"
                            rx="4.5"
                            fill="currentColor"
                            mask={`url(#${maskId})`}
                        />
                    </>
                ) : (
                    <>
                        <rect
                            x="2.8"
                            y="4.1"
                            width="18.4"
                            height="15.8"
                            rx="4.2"
                            stroke="currentColor"
                            strokeWidth="1.65"
                        />
                        <path
                            d="M12 7.6 13.1 10.9 16.4 12 13.1 13.1 12 16.4 10.9 13.1 7.6 12 10.9 10.9 12 7.6Z"
                            fill="currentColor"
                        />
                    </>
                )}
            </svg>
        );
    }

    if (id === "video") {
        return (
            <svg
                key={stateKey}
                width={size}
                height={size}
                viewBox="0 0 24 24"
                fill="none"
                aria-hidden="true"
                className={active ? "sb-ico sb-ico-video-on" : "sb-ico"}
            >
                {active ? (
                    <>
                        <defs>
                            <mask id={maskId}>
                                <rect x="0" y="0" width="24" height="24" fill="white" />
                                <path
                                    className="sb-part-play"
                                    d="M10.1 8.95c0-.64.7-1.03 1.24-.7l5.15 3.05c.52.31.52 1.09 0 1.4l-5.15 3.05c-.54.33-1.24-.06-1.24-.7v-6.1Z"
                                    fill="black"
                                />
                            </mask>
                        </defs>
                        <rect
                            className="sb-part-main"
                            x="2.5"
                            y="4"
                            width="19"
                            height="16"
                            rx="4.5"
                            fill="currentColor"
                            mask={`url(#${maskId})`}
                        />
                    </>
                ) : (
                    <>
                        <rect
                            x="2.8"
                            y="4.3"
                            width="18.4"
                            height="15.4"
                            rx="4.2"
                            stroke="currentColor"
                            strokeWidth="1.65"
                        />
                        <path
                            d="M10.3 9.25c0-.56.62-.9 1.1-.61l4.4 2.75c.45.28.45.94 0 1.22l-4.4 2.75c-.48.29-1.1-.05-1.1-.61v-5.5Z"
                            fill="currentColor"
                        />
                    </>
                )}
            </svg>
        );
    }

    if (id === "prompts") {
        // 候选 1：圆润语录气泡（方正圆角对话泡 + 饱满双引号）
        return (
            <svg
                key={stateKey}
                width={size}
                height={size}
                viewBox="0 0 24 24"
                fill="none"
                aria-hidden="true"
                className={active ? "sb-ico sb-ico-prompts-on" : "sb-ico"}
            >
                {active ? (
                    <>
                        <defs>
                            <mask id={maskId}>
                                <rect x="0" y="0" width="24" height="24" fill="white" />
                                <path
                                    d="M7.6 12.1c0-1.9 1.2-3.4 3-3.9l.5 1.4c-.9.3-1.4 1-1.5 1.8h1.2v3.3H7.6v-2.6Zm5.6 0c0-1.9 1.2-3.4 3-3.9l.5 1.4c-.9.3-1.4 1-1.5 1.8h1.2v3.3h-3.2v-2.6Z"
                                    fill="black"
                                />
                            </mask>
                        </defs>
                        <path
                            className="sb-part-main"
                            d="M3 7.8A4.3 4.3 0 0 1 7.3 3.5h9.4A4.3 4.3 0 0 1 21 7.8v7.4a4.3 4.3 0 0 1-4.3 4.3h-6.1l-4.2 2.4c-.6.34-1.34-.1-1.34-.78V19.3A4.3 4.3 0 0 1 3 15.2V7.8Z"
                            fill="currentColor"
                            mask={`url(#${maskId})`}
                        />
                    </>
                ) : (
                    <>
                        <path
                            d="M3.2 7.8A4 4 0 0 1 7.2 3.8h9.6a4 4 0 0 1 4 4v7.2a4 4 0 0 1-4 4h-6l-4 2.3c-.55.3-1.22-.1-1.22-.72V18.9A4 4 0 0 1 3.2 15V7.8Z"
                            stroke="currentColor"
                            strokeWidth="1.65"
                            strokeLinejoin="round"
                        />
                        <path
                            d="M7.8 11.9c0-1.7 1.05-3.05 2.7-3.5l.45 1.3c-.8.25-1.25.85-1.35 1.55h1.05v2.95H7.8v-2.3Zm5.4 0c0-1.7 1.05-3.05 2.7-3.5l.45 1.3c-.8.25-1.25.85-1.35 1.55h1.05v2.95h-2.85v-2.3Z"
                            fill="currentColor"
                        />
                    </>
                )}
            </svg>
        );
    }

    if (id === "skills") {
        // 技能中心：精装书签手册（与「智能工具」三方格星芒彻底区分，一眼识别技能方法论）
        return (
            <svg
                key={stateKey}
                width={size}
                height={size}
                viewBox="0 0 24 24"
                fill="none"
                aria-hidden="true"
                className={active ? "sb-ico sb-ico-skills-on" : "sb-ico"}
            >
                {active ? (
                    <>
                        <defs>
                            <mask id={maskId}>
                                <rect x="0" y="0" width="24" height="24" fill="white" />
                                <rect x="7.8" y="3" width="1.6" height="18" fill="black" />
                                <path d="M13 3h4v6.6l-2-1.4-2 1.4V3Z" fill="black" />
                            </mask>
                        </defs>
                        <rect
                            className="sb-part-main"
                            x="4.2"
                            y="3"
                            width="15.6"
                            height="18"
                            rx="3.2"
                            fill="currentColor"
                            mask={`url(#${maskId})`}
                        />
                    </>
                ) : (
                    <>
                        <rect
                            x="4.5"
                            y="3.2"
                            width="15"
                            height="17.6"
                            rx="3"
                            stroke="currentColor"
                            strokeWidth="1.65"
                        />
                        <path d="M8.6 3.2v17.6" stroke="currentColor" strokeWidth="1.5" />
                        <path
                            d="M13.2 3.2v6.2l1.8-1.3 1.8 1.3V3.2"
                            stroke="currentColor"
                            strokeWidth="1.45"
                            strokeLinejoin="round"
                        />
                    </>
                )}
            </svg>
        );
    }

    if (id === "tools") {
        // 智能工具：三圆角方格 + 右上角四角星芒（精准表达「智能工具矩阵」）
        return (
            <svg
                key={stateKey}
                width={size}
                height={size}
                viewBox="0 0 24 24"
                fill="none"
                aria-hidden="true"
                className={active ? "sb-ico sb-ico-tools-on" : "sb-ico"}
            >
                {active ? (
                    <>
                        <rect className="sb-part-main" x="3" y="3" width="7.8" height="7.8" rx="2.4" fill="currentColor" />
                        <rect className="sb-part-main" x="3" y="13.2" width="7.8" height="7.8" rx="2.4" fill="currentColor" />
                        <rect className="sb-part-main" x="13.2" y="13.2" width="7.8" height="7.8" rx="2.4" fill="currentColor" />
                        <path
                            className="sb-part-spark"
                            d="M17.1 2.4c.22-.68 1.18-.68 1.4 0l.72 2.24c.1.3.34.54.64.64l2.24.72c.68.22.68 1.18 0 1.4l-2.24.72a.95.95 0 0 0-.64.64l-.72 2.24c-.22.68-1.18.68-1.4 0l-.72-2.24a.95.95 0 0 0-.64-.64l-2.24-.72c-.68-.22-.68-1.18 0-1.4l2.24-.72c.3-.1.54-.34.64-.64l.72-2.24Z"
                            fill="currentColor"
                        />
                    </>
                ) : (
                    <>
                        <rect x="3.2" y="3.2" width="7.4" height="7.4" rx="2.2" stroke="currentColor" strokeWidth="1.65" />
                        <rect x="3.2" y="13.4" width="7.4" height="7.4" rx="2.2" stroke="currentColor" strokeWidth="1.65" />
                        <rect x="13.4" y="13.4" width="7.4" height="7.4" rx="2.2" stroke="currentColor" strokeWidth="1.65" />
                        <path
                            d="M17.1 3.1 18 5.8l2.7.9-2.7.9-.9 2.7-.9-2.7-2.7-.9 2.7-.9.9-2.7Z"
                            stroke="currentColor"
                            strokeWidth="1.45"
                            strokeLinejoin="round"
                        />
                    </>
                )}
            </svg>
        );
    }

    // assets
    return (
        <svg
            key={stateKey}
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            aria-hidden="true"
            className={active ? "sb-ico sb-ico-assets-on" : "sb-ico"}
        >
            {active ? (
                <>
                    <defs>
                        <mask id={maskId}>
                            <rect x="0" y="0" width="24" height="24" fill="white" />
                            <rect x="8.5" y="10.4" width="7" height="2" rx="1" fill="black" />
                        </mask>
                    </defs>
                    <path
                        className="sb-part-lid"
                        d="M5.5 5.4A2.4 2.4 0 0 1 7.9 3h8.2a2.4 2.4 0 0 1 2.4 2.4v.8H5.5v-.8Z"
                        fill="currentColor"
                        opacity="0.52"
                    />
                    <rect
                        className="sb-part-main"
                        x="2.8"
                        y="7.4"
                        width="18.4"
                        height="13.6"
                        rx="4"
                        fill="currentColor"
                        mask={`url(#${maskId})`}
                    />
                </>
            ) : (
                <>
                    <path
                        d="M6.2 5.4A2.2 2.2 0 0 1 8.4 3.2h7.2a2.2 2.2 0 0 1 2.2 2.2v1.8H6.2V5.4Z"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinejoin="round"
                    />
                    <rect
                        x="3"
                        y="7.4"
                        width="18"
                        height="13.2"
                        rx="3.8"
                        stroke="currentColor"
                        strokeWidth="1.65"
                    />
                    <path d="M9.5 12h5" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" />
                </>
            )}
        </svg>
    );
}
