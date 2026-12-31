import { useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { App, Modal, Spin } from "antd";
import { useTranslation } from "react-i18next";
import { canvasThemes } from "@/lib/canvas-theme";
import { readImageMeta } from "@/lib/image-utils";
import { imageEditorTheme } from "@/lib/image-editor/theme";
import { IMAGE_EDITOR_EN, IMAGE_EDITOR_ZH } from "@/lib/image-editor/translations";
import { useThemeStore } from "@/stores/use-theme-store";

/**
 * 图片节点「编辑图片」弹窗（2026-11-15）。
 *
 * 编辑器是 `react-filerobot-image-editor`（MIT，v5 beta，React 19）。
 * 它把 konva + styled-components 一起带进来、体积不小，所以**动态 import**：
 * 只有用户第一次点「编辑图片」时才下载这段 chunk，不拖画布首屏。
 * 样式由 styled-components 运行时注入，无需单独 import css（已核对包内无 .css 入口）。
 *
 * 尺寸与「裁剪」弹窗对齐（`canvas-node-crop-dialog.tsx`）：宽 780、居中、正文 `min(62vh, 620px)`。
 * 不要铺满视口 —— 用户明确要求跟裁剪弹窗一个量级。
 *
 * ⚠️ 翻译是**模块级可变状态**（见 `lib/image-editor/translations.ts` 的说明）：
 * 切换语言/主题时必须用 `key` 强制重挂编辑器，否则词典与 palette 都不会重新应用。
 */

export type ImageEditorSavePayload = {
    imageBase64?: string;
    imageCanvas?: HTMLCanvasElement;
    mimeType?: string;
    width?: number;
    height?: number;
};

type EditorComponent = ComponentType<{
    source: string;
    onSave: (saved: ImageEditorSavePayload) => void;
    onClose: () => void;
    savingPixelRatio: number;
    previewPixelRatio: number;
    defaultSavedImageType?: "png" | "jpeg" | "jpg" | "webp";
    defaultSavedImageName?: string;
    closeAfterSave?: boolean;
    /**
     * ⚠️ 这个包里它的语义是「返回 false = 跳过另存为弹窗」，返回其它值反而会弹窗。
     * 见 `lib/components/buttons/SaveButton/index.js` 的 `Z()`：
     * `!i.current && typeof onBeforeSave === "function" && onBeforeSave(R) !== false` 才 `O(true)`。
     */
    onBeforeSave?: (saved: { name?: string; extension?: string }) => boolean | void;
    /** 容器尺寸变化时重算画布（Modal 从隐藏到可见会改变尺寸）。 */
    observePluginContainerSize?: boolean;
    /** 中英文完整词典，见 `lib/image-editor/translations.ts`。 */
    translations?: Record<string, string>;
    language?: string;
    theme?: unknown;
    showBackButton?: boolean;
    /** 只保留这些标签页；顺序即展示顺序。 */
    tabsIds?: string[];
}>;

type Props = {
    open: boolean;
    /** 原图地址（节点 content，可能是 `/api/fs/raw/<id>` 或本会话的 blob URL）。 */
    imageUrl: string;
    imageName: string;
    /** 保存格式：默认 PNG 以保住透明通道；原图是 JPEG 时调用方传 "jpeg"。 */
    savedImageType?: "png" | "jpeg" | "webp";
    onClose: () => void;
    onSaved: (dataUrl: string, info: ImageEditorSavePayload) => void;
};

/**
 * 只留这四页：**水印、尺寸两页已按用户要求去掉**（2026-11-15）。
 * 取值必须用包内的 tab id 字符串（`TABS_IDS`），顺序即展示顺序。
 */
const EDITOR_TABS = ["Adjust", "Finetune", "Filters", "Annotate"];

/** 编辑器画布区（konva stage 容器）实测不到时的兜底尺寸：弹窗宽 780 扣掉左右两栏与顶底栏。 */
const ASSUMED_CANVAS_SIZE = { width: 420, height: 380 };

/** 缓冲区倍数上限：16 已覆盖「4K 图落在 250px 画布里」，再大只是白占内存。 */
const MAX_SAVING_PIXEL_RATIO = 16;

/** 原图尺寸还没解出来时退回包默认档（只在挂载后的极短窗口内生效）。 */
const FALLBACK_SAVING_PIXEL_RATIO = 4;

/**
 * `savingPixelRatio` 的基准**不是原图尺寸，而是编辑器画布上那张缩小后的预览图**。
 * 照抄包内三步（`react-filerobot-image-editor`）：
 * 1. `getOriginalSourceInitialScale` → 原图先按 `C = min(画布宽/原图宽, 画布高/原图高)` 缩到画布上，
 *    BaseLayer 的 Image 节点宽高就是 `原图 × C`；
 * 2. 保存前 `Konva.pixelRatio = savingPixelRatio`，konva 把该节点 `cache()` 成
 *    `原图 × C × savingPixelRatio` 的缓冲区（`konva/lib/Canvas.js` 读的就是这个全局值）；
 * 3. 导出时 `Node._toKonvaCanvas` 的 pixelRatio 恒为 1、画布尺寸取原图尺寸 —— 于是把缓冲区
 *    **拉伸回原图尺寸**输出，有效细节只有 `C × savingPixelRatio` 倍原图。
 *
 * `ratio=1` 时输出的仍是原图尺寸那张画布，但喂进去的位图只有画布可视尺寸那点细节（本弹窗里约几百 px），
 * 拉伸回去就是「尺寸没变、图糊了」。取 `1/C` 才让缓冲区正好等于原图分辨率 —— 不多占内存
 * （极限方向上缓冲区边长 ≤ 原图边长），也不欠。兜底用偏小的画布估值，宁可算大（多占内存）不能算小（出糊图）。
 */
export function computeSavingPixelRatio(imageSize: { width: number; height: number }, canvasSize: { width: number; height: number }) {
    const scale = Math.max(imageSize.width / canvasSize.width, imageSize.height / canvasSize.height);
    if (!Number.isFinite(scale) || scale <= 1) return 1;
    return Math.min(MAX_SAVING_PIXEL_RATIO, Math.ceil(scale));
}

/**
 * 主题补丁：包里有一部分颜色**写死成浅色/黄色**，不走 palette，只能盖 CSS。
 * 规则不加 `.canvas-image-editor-root` 前缀 —— 弹出的 Modal 可能被 portal 出去，
 * 加前缀会失效；这些类名（`FIE-*` / `Sfx*`）只有编辑器会产出，且补丁仅在编辑器打开时挂载。
 *
 * 覆盖清单：
 * - `FIE-close-button` 及其左侧竖线（`sc-etsyb6-0` Separator）：和 antd Modal 的 X 重复，一起隐藏；
 *   竖线只藏「右上操作区」那一条，别误伤中间「尺寸 ↔ 缩放」之间的分隔
 * - `FIE-modal-confirm-button`：确认弹窗按钮（包里 `warning-primary`，页面里是黄色）
 * - `SfxModalTitle-Icon`：警示图标底圈（包里写死 `orange-0-1-overlay`）
 * - `SfxInput-root`：所有输入框（`input.utils.js` 直接读 `lightPalette`，深色下是白块）
 * - `sc-m42fbk-0`：滤镜/微调的全屏 loading 遮罩（写死白色 0.78）
 * - `sc-1nr0bka-3/4`：滤镜、标注轮播的左右白色渐隐
 *
 * ⚠️ 升级 `react-filerobot-image-editor` / `@scaleflex/ui` 后要重新核这些类名。
 */
const PATCH_CSS_LIGHT = `
[data-testid="FIE-close-button"],
[data-testid="FIE-topbar-control-buttons"] > .sc-etsyb6-0 { display:none !important; }
[data-testid="FIE-modal-confirm-button"] { background-color:#171717 !important; color:#fafafa !important; }
[data-testid="FIE-modal-confirm-button"]:hover { background-color:#262626 !important; }
[data-testid="FIE-modal-confirm-button"]:active { background-color:#000000 !important; }
[data-testid="FIE-modal-cancel-button"] { color:#262626 !important; border:1px solid #d4d4d4 !important; background:transparent !important; }
.SfxModalTitle-Icon { background-color:rgba(23,23,23,.06) !important; color:#171717 !important; }
.SfxInput-root { background-color:#fafafa !important; border-color:#d4d4d4 !important; color:#262626 !important; }
.SfxInput-root:hover { background-color:#f5f5f5 !important; border-color:#a3a3a3 !important; }
.SfxInput-root:focus-within { background-color:#ffffff !important; border-color:#171717 !important; }
.sc-m42fbk-0 { background: rgba(255,255,255,.72) !important; }
`;

const PATCH_CSS_DARK = `
[data-testid="FIE-close-button"],
[data-testid="FIE-topbar-control-buttons"] > .sc-etsyb6-0 { display:none !important; }
[data-testid="FIE-modal-confirm-button"] { background-color:#fafafa !important; color:#171717 !important; }
[data-testid="FIE-modal-confirm-button"]:hover { background-color:#e5e5e5 !important; }
[data-testid="FIE-modal-confirm-button"]:active { background-color:#d4d4d4 !important; }
[data-testid="FIE-modal-cancel-button"] { color:#f5f5f5 !important; border:1px solid #404040 !important; background:transparent !important; }
.SfxModalTitle-Icon { background-color:rgba(250,250,250,.10) !important; color:#fafafa !important; }
.SfxInput-root { background-color:#262626 !important; border-color:#404040 !important; color:#f5f5f5 !important; }
.SfxInput-root:hover { background-color:#2e2e2e !important; border-color:#737373 !important; }
.SfxInput-root:focus-within { background-color:#262626 !important; border-color:#fafafa !important; }
.sc-m42fbk-0 { background: rgba(13,13,13,.78) !important; }
.sc-1nr0bka-3 { background: linear-gradient(90deg,#1a1a1a 1.56%,rgba(26,26,26,.89) 52.4%,rgba(26,26,26,.53) 76.04%,rgba(26,26,26,0) 100%) !important; }
.sc-1nr0bka-4 { background: linear-gradient(270deg,#1a1a1a 1.56%,rgba(26,26,26,.89) 52.4%,rgba(26,26,26,.53) 76.04%,rgba(26,26,26,0) 100%) !important; }
`;

export function CanvasImageEditorDialog({ open, imageUrl, imageName, savedImageType = "png", onClose, onSaved }: Props) {
    const { message } = App.useApp();
    const { t, i18n } = useTranslation();
    const mode = useThemeStore((s) => s.theme);
    const [Editor, setEditor] = useState<EditorComponent | null>(null);
    const rootRef = useRef<HTMLDivElement>(null);
    const [imageSize, setImageSize] = useState<{ width: number; height: number } | null>(null);
    const [canvasSize, setCanvasSize] = useState<{ width: number; height: number } | null>(null);

    const isZh = (i18n.language || "").startsWith("zh");
    const palette = canvasThemes[mode].node;

    const savingPixelRatio = useMemo(() => (imageSize ? computeSavingPixelRatio(imageSize, canvasSize ?? ASSUMED_CANVAS_SIZE) : FALLBACK_SAVING_PIXEL_RATIO), [imageSize, canvasSize]);

    useEffect(() => {
        if (!open) {
            setImageSize(null);
            setCanvasSize(null);
            return;
        }
        let canceled = false;
        void readImageMeta(imageUrl).then((meta) => {
            if (!canceled) setImageSize({ width: meta.width, height: meta.height });
        });
        return () => {
            canceled = true;
        };
    }, [open, imageUrl]);

    // 量编辑区尺寸。konva 的画布容器要等编辑器挂载、图片就位后才有非零尺寸，而本项目约定用
    // setTimeout 轮询而不是 ResizeObserver（后者在部分宿主环境里不回调，见 AGENTS §3.5.1）。
    // 轮询不到也没关系：兜底估值偏保守，算出来只会偏清晰、不会退回糊的那一档。
    useEffect(() => {
        if (!open || !Editor) return;
        let canceled = false;
        let timer = 0;
        const measure = () => {
            if (canceled) return;
            const container = rootRef.current?.querySelector<HTMLElement>('[data-testid="FIE-canvas-container"]');
            const width = container?.clientWidth || 0;
            const height = container?.clientHeight || 0;
            if (!width || !height) {
                timer = window.setTimeout(measure, 100);
                return;
            }
            setCanvasSize({ width, height });
        };
        const onWindowResize = () => {
            window.clearTimeout(timer);
            timer = window.setTimeout(measure, 100);
        };
        timer = window.setTimeout(measure, 60);
        window.addEventListener("resize", onWindowResize);
        return () => {
            canceled = true;
            window.clearTimeout(timer);
            window.removeEventListener("resize", onWindowResize);
        };
    }, [open, Editor]);

    useEffect(() => {
        if (!open || Editor) return;
        let canceled = false;
        void import("react-filerobot-image-editor")
            .then((module) => {
                if (!canceled) setEditor(() => module.default as unknown as EditorComponent);
            })
            .catch((error) => {
                console.error(error);
                if (canceled) return;
                message.error(t("canvas.imageEditor.loadFailed"));
                onClose();
            });
        return () => {
            canceled = true;
        };
    }, [open, Editor, message, t, onClose]);

    const handleSave = (saved: ImageEditorSavePayload) => {
        // imageCanvas 只在少数保存选项下出现；优先用 imageBase64（带真实 mime）。
        const dataUrl = saved.imageBase64 || saved.imageCanvas?.toDataURL(saved.mimeType || "image/png") || "";
        if (!dataUrl) {
            message.error(t("canvas.imageEditor.saveFailed"));
            return;
        }
        onSaved(dataUrl, saved);
    };

    return (
        <Modal title={t("canvas.imageEditor.title")} open={open} onCancel={onClose} footer={null} width={780} centered destroyOnHidden styles={{ body: { height: "min(62vh, 620px)", padding: 0, overflow: "hidden" } }}>
            <div ref={rootRef} className="canvas-image-editor-root h-full w-full">
                {mode === "dark" ? <style>{PATCH_CSS_DARK}</style> : <style>{PATCH_CSS_LIGHT}</style>}
                {Editor && imageUrl ? (
                    <Editor
                        key={`${isZh ? "zh" : "en"}-${mode}`}
                        source={imageUrl}
                        onSave={handleSave}
                        onClose={onClose}
                        // 出图分辨率见 computeSavingPixelRatio：基准是编辑器画布可视尺寸而非原图，
                        // 固定 1 会把原图缩到弹窗大小再拉伸回去（尺寸对、细节糊），所以按原图÷画布动态算。
                        savingPixelRatio={savingPixelRatio}
                        previewPixelRatio={Math.min(window.devicePixelRatio || 1, 2)}
                        defaultSavedImageType={savedImageType}
                        defaultSavedImageName={imageName}
                        // 直接保存 → 回调里生成新节点，不弹「另存为」（用户要求）。
                        // 语义坑：返回 false 才是跳过弹窗，返回 true/undefined 都会弹。
                        onBeforeSave={() => false}
                        closeAfterSave
                        observePluginContainerSize
                        translations={isZh ? IMAGE_EDITOR_ZH : IMAGE_EDITOR_EN}
                        language={isZh ? "zh" : "en"}
                        theme={imageEditorTheme(mode)}
                        showBackButton={false}
                        tabsIds={EDITOR_TABS}
                    />
                ) : (
                    <div className="flex h-full flex-col items-center justify-center gap-3 text-sm" style={{ color: palette.muted }}>
                        <Spin />
                        <span>{t("canvas.imageEditor.loading")}</span>
                    </div>
                )}
            </div>
        </Modal>
    );
}