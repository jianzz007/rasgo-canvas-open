import defaultTranslations from "react-filerobot-image-editor/lib/context/defaultTranslations";

/**
 * Filerobot 编辑器文案（2026-11-15）。
 *
 * ⚠️ 这个包没有内置中文，而且它的翻译是**模块级可变状态**：
 * `translator.js` 里 `activatedTranslations` 是所有实例共用的一个对象，组件挂载时
 * `Object.assign(activatedTranslations, translations)` —— 一旦塞过中文，切回英文时
 * 只传 `{}` 是**不会还原**的（中文会一直留着，直到刷新页面）。
 *
 * 所以调用方必须在两种语言下都传**完整词典**：中文用下面的 `IMAGE_EDITOR_ZH`，
 * 英文用包自带的默认词典 `IMAGE_EDITOR_EN`。只传差异 = 切换语言后文案错乱。
 */

export const IMAGE_EDITOR_EN: Record<string, string> = defaultTranslations;

export const IMAGE_EDITOR_ZH: Record<string, string> = {
    // —— 通用 ——
    name: "名称",
    save: "保存",
    saveAs: "另存为",
    back: "返回",
    loading: "加载中…",
    resetOperations: "重置并删除全部操作",
    changesLoseWarningHint: "点击「重置」会丢弃当前的全部修改，是否继续？",
    discardChangesWarningHint: "关闭编辑窗口后，最后一次修改不会保存。",
    cancel: "取消",
    apply: "应用",
    warning: "提示",
    confirm: "确定",
    discardChanges: "放弃修改",

    // —— 顶部工具 ——
    undoTitle: "撤销上一步",
    redoTitle: "重做上一步",
    showImageTitle: "查看原图",
    zoomInTitle: "放大",
    fitTitle: "适应窗口",
    zoomOutTitle: "缩小",
    toggleZoomMenuTitle: "展开 / 收起缩放菜单",

    // —— 标签页 ——
    adjustTab: "调整",
    finetuneTab: "微调",
    filtersTab: "滤镜",
    watermarkTab: "水印",
    annotateTabLabel: "标注",
    resize: "尺寸",
    resizeTab: "尺寸",
    aiTab: "AI 工具",

    // —— 图片信息 / 上传 ——
    imageName: "图片名称",
    invalidImageError: "图片无效。",
    uploadImageError: "图片上传失败。",
    areNotImages: "不是图片",
    isNotImage: "不是图片",
    toBeUploaded: "待上传",
    importing: "导入中…",
    addImage: "添加图片",
    uploadImage: "上传图片",
    fromGallery: "从图库选择",
    addImageTitle: "选择要添加的图片…",
    mutualizedFailedToLoadImg: "图片加载失败。",

    // —— 裁剪 ——
    cropTool: "裁剪",
    original: "原始",
    custom: "自定义",
    square: "正方形",
    landscape: "横版",
    portrait: "竖版",
    ellipse: "椭圆",
    classicTv: "经典电视",
    cinemascope: "宽银幕",
    cropItemNoEffect: "该裁剪项暂无预览",
    cropSizeLowerThanResizedWarning: "提示：裁剪区域小于设置好的输出尺寸，画质可能会下降",
    actualSize: "实际尺寸（100%）",
    fitSize: "适应窗口",

    // —— 工具名 ——
    arrowTool: "箭头",
    blurTool: "模糊",
    brightnessTool: "亮度",
    contrastTool: "对比度",
    ellipseTool: "椭圆",
    unFlipX: "取消水平翻转",
    flipX: "水平翻转",
    unFlipY: "取消垂直翻转",
    flipY: "垂直翻转",
    hsvTool: "色相 / 饱和度",
    hue: "色相",
    brightness: "亮度",
    saturation: "饱和度",
    value: "明度",
    imageTool: "图片",
    lineTool: "直线",
    penTool: "画笔",
    polygonTool: "多边形",
    sides: "边数",
    rectangleTool: "矩形",
    cornerRadius: "圆角",
    rotateTool: "旋转",
    textTool: "文字",
    warmthTool: "色温",
    objectRemovalTool: "消除物体",
    objectRemovalBrushSize: "笔刷大小（像素）",
    objectRemovalApplyButton: "应用",
    objectRemovalBrushMode: "笔刷形状",
    objectRemovalBrushCircleType: "圆形笔刷",
    objectRemovalBrushSquareType: "方形笔刷",
    objectRemovalApplyingText: "正在消除所选区域",
    objectRemovalMarkModeTooltip: "标记模式",
    objectRemovalUnMarkModeTooltip: "取消标记模式",
    objectRemovalCancelConfirmationTitle: "取消处理",
    objectRemovalCancelConfirmationHint: "确定要取消去除",
    objectRemovalCancelConfirmationHintCompletion: "中的物体吗？",
    theKeyword: "该",

    // —— 尺寸 / 文字 ——
    resizeWidthTitle: "宽度（像素）",
    resizeHeightTitle: "高度（像素）",
    toggleRatioLockTitle: "锁定 / 解锁比例",
    resetSize: "恢复原始尺寸",
    textSpacings: "文字间距",
    textAlignment: "对齐方式",
    fontFamily: "字体",
    size: "字号",
    letterSpacing: "字距",
    lineHeight: "行高",

    // —— 水印 ——
    addWatermark: "添加水印",
    addTextWatermark: "添加文字水印",
    addWatermarkTitle: "选择水印类型",
    uploadWatermark: "上传水印",
    addWatermarkAsText: "以文字形式添加",
    padding: "内边距",
    paddings: "内边距",
    shadow: "阴影",
    horizontal: "水平",
    vertical: "垂直",
    blur: "模糊",
    opacity: "不透明度",
    transparency: "透明度",
    position: "位置",
    stroke: "描边",

    // —— 保存弹窗 ——
    saveAsModalTitle: "另存为",
    extension: "扩展名",
    format: "格式",
    nameIsRequired: "请输入名称。",
    quality: "质量",
    imageDimensionsHoverTitle: "保存尺寸（宽 × 高）",

    // —— 其它 ——
    tabsMenu: "菜单",
    download: "下载",
    width: "宽度",
    height: "高度",
    px: "像素",
    invalidTextContent: "文字内容无效",
    baselineShift: "基线偏移",
};