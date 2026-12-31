/**
 * 绘画弹窗的图形层：命令模型 + 绘制 + 命中测试 + 包围盒 + 白底合成。
 *
 * 这里全部是纯函数，不依赖 React —— 撤销/重做要靠**确定性重放**，逻辑放在组件里
 * 就没法单独推敲了。
 *
 * ## 为什么是「命令日志」而不是「元素列表」
 *
 * 橡皮与「移动 / 缩放」都不是对最终像素的赋值，而是**作用在已有内容上的操作**：
 * 先擦后画和先画后擦结果完全不同，移动一笔更是要把它当初擦掉的东西一起带走。
 * 所以历史记录必须保留操作顺序，重放时从空白开始逐条应用，结果才唯一确定。
 * 元素列表做不到这一点 —— 它只描述终态，丢掉了顺序。
 *
 * ## 变换（移动 / 缩放）
 *
 * `move` 与 `resize` 都折叠成同一个**仿射变换**（只有平移与轴对齐缩放，没有旋转）：
 *
 *     p' = (sx·px + tx,  sy·py + ty)
 *
 * 折叠规则（`R` 是新增的缩放、`T` 是已有变换，组合结果都是 `R∘T`）：
 * - `move(dx,dy)`   → `tx += dx`，`ty += dy`
 * - `resize(a,f)`   → `s *= f`，`t = f·t + a·(1-f)`
 *
 * 用统一的变换而不是「记住新坐标」，是因为连续缩放时每一步都是相对**上一步的结果**
 * 再变换一次，只存最终坐标反而要在拖动过程中反复反推原始值。
 *
 * ## 双缓冲
 *
 * `paint` 层放已提交的内容（透明底），只在撤销/重做时整体重放；
 * `overlay` 层放拖拽预览与选中框，每次 move 清空重画。
 * 绘制过程中**增量画**，避免每次 pointermove 都重放几百笔。
 * 白底由容器上的 CSS 背景提供，橡皮因此只需 `destination-out`，
 * 导出时再把 paint 层合成到白底上。
 */

export type Point = { x: number; y: number };

export type DrawMode = "paint" | "erase";

export type ShapeKind = "rect" | "ellipse" | "triangle" | "diamond" | "star" | "line" | "arrow";

export type Bounds = { x: number; y: number; width: number; height: number };

/** 与参考图底部色板一致的 13 色。首项为黑，即默认笔色。 */
export const DRAW_COLORS = ["#000000", "#6b7280", "#92400e", "#dc2626", "#ea580c", "#f59e0b", "#16a34a", "#0d9488", "#0284c7", "#2563eb", "#4f46e5", "#a855f7", "#db2777"] as const;

export const MIN_BRUSH_SIZE = 2;
export const MAX_BRUSH_SIZE = 100;
export const DEFAULT_BRUSH_SIZE = 6;

/** 缩放后线宽的下限/上限，避免连续缩放把笔画变成看不见或糊成一片。 */
const MIN_SIZE_SCALE = 0.05;
const MAX_SIZE_SCALE = 20;

export type StrokeCommand = {
    kind: "stroke";
    id: string;
    mode: DrawMode;
    color: string;
    size: number;
    points: Point[];
};

type TextCommand = {
    kind: "text";
    id: string;
    x: number;
    y: number;
    text: string;
    color: string;
    size: number;
};

type ShapeCommand = {
    kind: "shape";
    id: string;
    shape: ShapeKind;
    from: Point;
    to: Point;
    color: string;
    size: number;
};

/** 移动是**独立的一条命令**，不是改写先前那条的坐标 —— 见文件头「命令日志」。 */
type MoveCommand = { kind: "move"; id: string; dx: number; dy: number };

/** 以 `anchor` 为不动点，把元素在 x/y 上分别缩放 `sx`/`sy` 倍。 */
type ResizeCommand = { kind: "resize"; id: string; anchor: Point; sx: number; sy: number };

/**
 * 换色：把某个元素整体改成另一个颜色。
 *
 * 与 move/resize 同理，它是一条**独立命令**而不是改写原命令的 `color` ——
 * 改写下标会同时改掉「这条笔迹当初是用什么颜色画的」这段历史，
 * 撤销一次就再也回不去；作为独立命令则重放语义天然正确。
 */
type RecolorCommand = { kind: "recolor"; id: string; color: string };

type ClearCommand = { kind: "clear" };

export type DrawCommand = StrokeCommand | TextCommand | ShapeCommand | MoveCommand | ResizeCommand | RecolorCommand | ClearCommand;

/** 可被选中、可被移动/缩放的元素 —— `move`/`resize`/`clear` 不是元素。 */
export type DrawElement = StrokeCommand | TextCommand | ShapeCommand;

export function isDrawElement(command: DrawCommand): command is DrawElement {
    return command.kind === "stroke" || command.kind === "text" || command.kind === "shape";
}

// ---------------------------------------------------------------------------
// 仿射变换
// ---------------------------------------------------------------------------

/** `p' = (sx·px + tx, sy·py + ty)` */
export type ElementTransform = { sx: number; sy: number; tx: number; ty: number };

export const IDENTITY_TRANSFORM: ElementTransform = { sx: 1, sy: 1, tx: 0, ty: 0 };

export function composeMove(transform: ElementTransform, dx: number, dy: number): ElementTransform {
    return { ...transform, tx: transform.tx + dx, ty: transform.ty + dy };
}

/** 组合顺序是 `R∘T`：先把已有变换作用上去，再按 `anchor` 缩放。 */
export function composeResize(transform: ElementTransform, anchor: Point, sx: number, sy: number): ElementTransform {
    return {
        sx: transform.sx * sx,
        sy: transform.sy * sy,
        tx: sx * transform.tx + anchor.x * (1 - sx),
        ty: sy * transform.ty + anchor.y * (1 - sy),
    };
}

/**
 * 把一个元素按变换映射到新位置。
 *
 * 线宽（`size`）按**几何平均** `√|sx·sy|` 缩放：等比缩放（角柄拖动）时恰好等于缩放倍数，
 * 单轴缩放（边柄拖动）时取一个折中值 —— 直接取 `sx` 会让竖向拉伸把横线也拉粗得离谱。
 */
export function transformElementBy(element: DrawElement, transform: ElementTransform): DrawElement {
    const { sx, sy, tx, ty } = transform;
    const mapPoint = (point: Point): Point => ({ x: sx * point.x + tx, y: sy * point.y + ty });
    const sizeScale = clamp(Math.sqrt(Math.abs(sx * sy)), MIN_SIZE_SCALE, MAX_SIZE_SCALE);
    if (element.kind === "stroke") {
        return { ...element, points: element.points.map(mapPoint), size: element.size * sizeScale };
    }
    if (element.kind === "text") {
        return { ...element, x: sx * element.x + tx, y: sy * element.y + ty, size: element.size * sizeScale };
    }
    return { ...element, from: mapPoint(element.from), to: mapPoint(element.to), size: element.size * sizeScale };
}

// ---------------------------------------------------------------------------
// 命令 → 元素解析
// ---------------------------------------------------------------------------

export type ResolvedElement = DrawElement & { transform: ElementTransform };

/**
 * 按顺序走一遍命令，把 `move` / `resize` 折叠进它指向的元素，得到「各元素最终在哪里」。
 * 只用于选中框、命中测试与拖拽预览 —— 绘制仍然走 `replayCommands` 逐条重放。
 *
 * 只返回**还活着**的元素（被清空或被擦干净的会被剔除），
 * 免得点空白处选中一个根本看不见的东西。
 */
export function resolveElements(commands: DrawCommand[]): ResolvedElement[] {
    const order: string[] = [];
    const transforms = new Map<string, ElementTransform>();
    const colors = new Map<string, string>();
    const lookup = new Map<string, DrawElement>();
    const createdIndex = new Map<string, number>();
    const clearedBefore = new Set<string>();

    commands.forEach((command, index) => {
        if (command.kind === "clear") {
            // 清空把此前创建的一切都抹掉。
            for (const id of order) clearedBefore.add(id);
            return;
        }
        if (command.kind === "move") {
            const current = transforms.get(command.id);
            if (current) transforms.set(command.id, composeMove(current, command.dx, command.dy));
            return;
        }
        if (command.kind === "resize") {
            const current = transforms.get(command.id);
            if (current) transforms.set(command.id, composeResize(current, command.anchor, command.sx, command.sy));
            return;
        }
        if (command.kind === "recolor") {
            if (lookup.has(command.id)) colors.set(command.id, command.color);
            return;
        }
        order.push(command.id);
        transforms.set(command.id, IDENTITY_TRANSFORM);
        lookup.set(command.id, command);
        createdIndex.set(command.id, index);
    });

    // 橡皮只影响**它之前**画上去的东西，所以按创建位置取「之后的所有橡皮笔迹」。
    const erasers: { command: StrokeCommand; index: number }[] = [];
    commands.forEach((command, index) => {
        if (command.kind === "stroke" && command.mode === "erase") erasers.push({ command, index });
    });

    const result: ResolvedElement[] = [];
    for (const id of order) {
        const element = lookup.get(id);
        const transform = transforms.get(id);
        if (!element || !transform) continue;
        if (clearedBefore.has(id)) continue;
        const moved = transformElementBy(element, transform) as ResolvedElement;
        const override = colors.get(id);
        const colored = override ? ({ ...moved, color: override } as ResolvedElement) : moved;
        const created = createdIndex.get(id) ?? 0;
        const later = erasers.filter((eraser) => eraser.index > created).map((eraser) => eraser.command);
        if (later.length && isFullyErased(colored, later)) continue;
        result.push(colored);
    }
    return result;
}

/**
 * 一个元素是否已被橡皮彻底擦掉。
 *
 * 只做「采样点全部落在某条橡皮笔迹内」这一层判断 —— 用来让**整条被擦掉的笔**
 * 不再响应点选。部分擦除（还有可见残段）仍视为存活，否则用户点它时选不中会莫名其妙。
 */
function isFullyErased(element: DrawElement, erasers: StrokeCommand[]): boolean {
    const samples = sampleElement(element);
    if (!samples.length) return false;
    return samples.every((point) => erasers.some((eraser) => strokeHitsPoint(eraser, point)));
}

function sampleElement(element: DrawElement): Point[] {
    if (element.kind === "stroke") return element.points.length ? element.points : [];
    if (element.kind === "text") return [{ x: element.x, y: element.y }];
    const { from, to } = element;
    if (element.shape === "line" || element.shape === "arrow") return [{ x: from.x, y: from.y }, { x: to.x, y: to.y }];
    const outline = shapeOutline(element.shape, from, to);
    if (outline) {
        // 多边形：沿每条边等分采样，让「是否被橡皮擦干净」的判定贴合实际轮廓。
        const samples: Point[] = [];
        for (let index = 0; index < outline.length; index += 1) {
            const start = outline[index];
            const end = outline[(index + 1) % outline.length];
            for (let step = 0; step <= 4; step += 1) {
                const ratio = step / 4;
                samples.push({ x: start.x + (end.x - start.x) * ratio, y: start.y + (end.y - start.y) * ratio });
            }
        }
        return samples;
    }
    const minX = Math.min(from.x, to.x);
    const maxX = Math.max(from.x, to.x);
    const minY = Math.min(from.y, to.y);
    const maxY = Math.max(from.y, to.y);
    const samples: Point[] = [];
    for (let step = 0; step <= 8; step += 1) {
        const ratio = step / 8;
        samples.push({ x: minX + (maxX - minX) * ratio, y: minY }, { x: minX + (maxX - minX) * ratio, y: maxY }, { x: minX, y: minY + (maxY - minY) * ratio }, { x: maxX, y: minY + (maxY - minY) * ratio });
    }
    return samples;
}

function strokeHitsPoint(stroke: StrokeCommand, point: Point) {
    const radius = stroke.size / 2;
    if (stroke.points.length === 1) return distance(stroke.points[0], point) <= radius;
    for (let index = 1; index < stroke.points.length; index += 1) {
        if (distanceToSegment(point, stroke.points[index - 1], stroke.points[index]) <= radius) return true;
    }
    return false;
}

/**
 * 多边形形状的顶点（外接于 `from`→`to` 决定的矩形）。
 *
 * 返回 `null` 表示这个形状不是「按外接矩形生成的多边形」（矩形/椭圆/直线/箭头），
 * 由各自的绘制分支处理。
 *
 * 三处都要用同一份顶点：**绘制、橡皮擦除判定、命中测试** —— 各写一份迟早会走样，
 * 表现为「看着在这里却点不中」。
 */
export function shapeOutline(shape: ShapeKind, from: Point, to: Point): Point[] | null {
    const minX = Math.min(from.x, to.x);
    const maxX = Math.max(from.x, to.x);
    const minY = Math.min(from.y, to.y);
    const maxY = Math.max(from.y, to.y);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const rx = (maxX - minX) / 2;
    const ry = (maxY - minY) / 2;

    if (shape === "triangle") {
        return [
            { x: cx, y: minY },
            { x: maxX, y: maxY },
            { x: minX, y: maxY },
        ];
    }
    if (shape === "diamond") {
        return [
            { x: cx, y: minY },
            { x: maxX, y: cy },
            { x: cx, y: maxY },
            { x: minX, y: cy },
        ];
    }
    if (shape === "star") {
        // 五角星：外顶点与内顶点交替。内半径取外半径的 0.382（黄金分割，经典星形比例）。
        const points: Point[] = [];
        const inner = 0.382;
        for (let index = 0; index < 10; index += 1) {
            const ratio = index % 2 === 0 ? 1 : inner;
            const angle = -Math.PI / 2 + (index * Math.PI) / 5;
            points.push({ x: cx + Math.cos(angle) * rx * ratio, y: cy + Math.sin(angle) * ry * ratio });
        }
        return points;
    }
    return null;
}

/** 点到折线（可闭合）的最短距离。多边形形状的命中测试用。 */
function distanceToOutline(point: Point, vertices: Point[], closed: boolean): number {
    if (!vertices.length) return Infinity;
    let best = Infinity;
    for (let index = 1; index < vertices.length; index += 1) {
        best = Math.min(best, distanceToSegment(point, vertices[index - 1], vertices[index]));
    }
    if (closed && vertices.length > 2) best = Math.min(best, distanceToSegment(point, vertices[vertices.length - 1], vertices[0]));
    return best;
}

// ---------------------------------------------------------------------------
// 绘制
// ---------------------------------------------------------------------------

/**
 * 从空白开始逐条重放。撤销/重做、拖动预览都走这里。
 *
 * 顺序取自 `resolveElements`（保留创建顺序、折叠了 move/resize、剔除了死元素），
 * 所以变换命令不需要单独处理 —— 它们已经体现在元素的坐标里了。
 *
 * 一个已知的语义边界：先画、再擦、然后把那一笔**拖走**，被擦的部分会重新出现
 * （命令日志的字面结果就是「它离开了橡皮的位置」）。草图工具里这个组合极少出现，
 * 换成「擦除作用于元素自身」的模型反而会让重放不再确定，取舍后保留字面语义。
 *
 * `skipElementId` 供拖动时使用：把被拖的那条排除掉，由调用方在它该在的新位置单独画，
 * 否则画布上会同时出现原位置和新位置两份。
 */
export function replayCommands(canvas: HTMLCanvasElement | null, commands: DrawCommand[], options: { skipElementId?: string } = {}) {
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    context.clearRect(0, 0, canvas.width, canvas.height);
    for (const element of resolveElements(commands)) {
        if (options.skipElementId && element.id === options.skipElementId) continue;
        paintElement(context, element);
    }
}

/** 按 id 取元素当前所在的位置（已折叠变换）。拖动/缩放时用它取起始状态。 */
export function resolveElementById(commands: DrawCommand[], id: string): DrawElement | null {
    return resolveElements(commands).find((element) => element.id === id) ?? null;
}

/** 给某个元素换色。橡皮不是可视元素，换色对它没有意义。 */
export function recolorElementById(commands: DrawCommand[], id: string, color: string): DrawCommand[] {
    const element = resolveElements(commands).find((item) => item.id === id);
    if (!element || (element.kind === "stroke" && element.mode === "erase")) return commands;
    // 已经是这个颜色就不必再入一条历史 —— 免得撤销键要按好几次才看得出变化。
    if (element.color.toLowerCase() === color.toLowerCase()) return commands;
    return [...commands, { kind: "recolor", id, color }];
}

/** 取元素当前生效的颜色（已折叠换色）。选中态下用来高亮对应的色板项。 */
export function elementColor(commands: DrawCommand[], id: string): string | null {
    return resolveElements(commands).find((item) => item.id === id)?.color ?? null;
}

/**
 * 删掉某个元素：用「清空 + 其余元素按序重画」表示。
 *
 * 命令日志里没有「删除」这条命令，而新增一种就得多写一遍重放分支 ——
 * 换成清空再重画，与撤销栈天然兼容，不必为它单开状态。
 */
export function removeElementById(commands: DrawCommand[], id: string): DrawCommand[] {
    const remaining = commands.filter((command) => !("id" in command) || command.id !== id);
    return [{ kind: "clear" }, ...remaining];
}

/** 画一个元素（笔迹 / 文字 / 形状）。调用方负责清屏与顺序。 */
export function paintElement(context: CanvasRenderingContext2D, element: DrawElement) {
    if (element.kind === "stroke") {
        drawStroke(context, element);
    } else if (element.kind === "text") {
        drawText(context, element);
    } else {
        drawShape(context, element);
    }
}

/**
 * 二次贝塞尔平滑：以相邻两点的**中点**为曲线端点，原顶点做控制点。
 * 这是手写画板的经典做法 —— 比 `lineTo` 折线自然，又不需要引入 perfect-freehand
 * 那样的压感算法（本需求里笔宽由滑条决定，不做压感）。
 *
 * 端点单独补圆：曲线段从第一个中点才开始，不补的话起笔和收笔会缺一小截。
 */
function drawStroke(context: CanvasRenderingContext2D, stroke: StrokeCommand) {
    const { points, size, mode, color } = stroke;
    if (!points.length) return;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.lineWidth = size;
    context.strokeStyle = color;
    context.fillStyle = color;
    // 橡皮：擦的是 paint 层的 alpha，露出容器的白底。
    context.globalCompositeOperation = mode === "erase" ? "destination-out" : "source-over";

    if (points.length === 1) {
        context.beginPath();
        context.arc(points[0].x, points[0].y, size / 2, 0, Math.PI * 2);
        context.fill();
        return;
    }
    if (points.length === 2) {
        context.beginPath();
        context.moveTo(points[0].x, points[0].y);
        context.lineTo(points[1].x, points[1].y);
        context.stroke();
        return;
    }
    context.beginPath();
    context.moveTo(points[0].x, points[0].y);
    for (let index = 1; index < points.length - 1; index += 1) {
        const current = points[index];
        const next = points[index + 1];
        context.quadraticCurveTo(current.x, current.y, (current.x + next.x) / 2, (current.y + next.y) / 2);
    }
    const last = points[points.length - 1];
    context.lineTo(last.x, last.y);
    context.stroke();
}

/** 与 `drawText` 和测量共用同一套字体设置，否则选中框会和实际字形对不上。 */
export function textFont(size: number) {
    return `600 ${size}px "PingFang SC", "Microsoft YaHei", system-ui, sans-serif`;
}

function drawText(context: CanvasRenderingContext2D, command: TextCommand) {
    const lines = command.text.split("\n");
    context.globalCompositeOperation = "source-over";
    context.fillStyle = command.color;
    context.textAlign = "left";
    context.textBaseline = "top";
    context.font = textFont(command.size);
    const lineHeight = command.size * 1.25;
    lines.forEach((line, index) => context.fillText(line, command.x, command.y + index * lineHeight));
}

function drawShape(context: CanvasRenderingContext2D, command: ShapeCommand) {
    const { from, to, size, color, shape } = command;
    context.globalCompositeOperation = "source-over";
    context.lineCap = "round";
    context.lineJoin = "round";
    context.lineWidth = size;
    context.strokeStyle = color;
    context.fillStyle = color;

    if (shape === "line" || shape === "arrow") {
        context.beginPath();
        context.moveTo(from.x, from.y);
        context.lineTo(to.x, to.y);
        context.stroke();
        if (shape === "arrow") drawArrowHead(context, from, to, size);
        return;
    }
    const outline = shapeOutline(shape, from, to);
    if (outline) {
        // 三角形/菱形/五角星：与矩形、椭圆一致，**只描边不填充**，
        // 这样在草图上叠加时不会盖住底下的内容。
        context.beginPath();
        outline.forEach((vertex, index) => (index === 0 ? context.moveTo(vertex.x, vertex.y) : context.lineTo(vertex.x, vertex.y)));
        context.closePath();
        context.stroke();
        return;
    }
    const rect = { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), width: Math.abs(to.x - from.x), height: Math.abs(to.y - from.y) };
    context.beginPath();
    if (shape === "rect") context.rect(rect.x, rect.y, rect.width, rect.height);
    else context.ellipse(rect.x + rect.width / 2, rect.y + rect.height / 2, rect.width / 2, rect.height / 2, 0, 0, Math.PI * 2);
    context.stroke();
}

/**
 * 箭头头部。尺寸随线宽放大但有上下限 —— 细线配大箭头会像图钉，
 * 粗线配小箭头又看不出来。
 */
function drawArrowHead(context: CanvasRenderingContext2D, from: Point, to: Point, size: number) {
    const angle = Math.atan2(to.y - from.y, to.x - from.x);
    const length = Math.min(48, Math.max(10, size * 3.2));
    const spread = Math.PI / 7;
    context.beginPath();
    context.moveTo(to.x, to.y);
    context.lineTo(to.x - length * Math.cos(angle - spread), to.y - length * Math.sin(angle - spread));
    context.lineTo(to.x - length * Math.cos(angle + spread), to.y - length * Math.sin(angle + spread));
    context.closePath();
    context.fill();
}

// ---------------------------------------------------------------------------
// 包围盒与命中测试
// ---------------------------------------------------------------------------

let measureContext: CanvasRenderingContext2D | null | undefined;

/** 用真实字形测量文字宽度 —— 选中框必须贴合字形，不能用「字数×系数」估算。 */
function measureTextWidth(text: string, size: number) {
    const fallback = text.length * size * 0.62;
    if (typeof document === "undefined") return fallback;
    if (measureContext === undefined) measureContext = document.createElement("canvas").getContext("2d");
    if (!measureContext) return fallback;
    measureContext.font = textFont(size);
    return measureContext.measureText(text).width;
}

/**
 * 元素的外接矩形（含线宽余量）。选中框与缩放手柄都基于它。
 *
 * 箭头额外留出头部长度：箭头尖到 `to`，头部的两翼会超出线段两端。
 */
export function elementBounds(element: DrawElement): Bounds {
    if (element.kind === "stroke") {
        if (!element.points.length) return { x: 0, y: 0, width: 0, height: 0 };
        const half = element.size / 2;
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const point of element.points) {
            minX = Math.min(minX, point.x);
            minY = Math.min(minY, point.y);
            maxX = Math.max(maxX, point.x);
            maxY = Math.max(maxY, point.y);
        }
        return { x: minX - half, y: minY - half, width: maxX - minX + element.size, height: maxY - minY + element.size };
    }
    if (element.kind === "text") {
        const lines = element.text.split("\n");
        const lineHeight = element.size * 1.25;
        const width = Math.max(...lines.map((line) => measureTextWidth(line, element.size)), element.size);
        return { x: element.x, y: element.y, width, height: lineHeight * lines.length };
    }
    const minX = Math.min(element.from.x, element.to.x);
    const maxX = Math.max(element.from.x, element.to.x);
    const minY = Math.min(element.from.y, element.to.y);
    const maxY = Math.max(element.from.y, element.to.y);
    const headRoom = element.shape === "arrow" ? Math.min(48, Math.max(10, element.size * 3.2)) : 0;
    const pad = element.size / 2 + headRoom;
    return { x: minX - pad, y: minY - pad, width: maxX - minX + pad * 2, height: maxY - minY + pad * 2 };
}

/**
 * 找出点中了哪个元素，**后画的优先**（视觉上盖在上面的那个）。
 * 橡皮不参与点选 —— 它不是一个可移动的东西。
 */
export function hitTest(commands: DrawCommand[], point: Point): DrawElement | null {
    const elements = resolveElements(commands);
    for (let index = elements.length - 1; index >= 0; index -= 1) {
        const element = elements[index];
        if (element.kind === "stroke" && element.mode === "erase") continue;
        if (elementHitsPoint(element, point)) return element;
    }
    return null;
}

function elementHitsPoint(element: DrawElement, point: Point): boolean {
    if (element.kind === "stroke") return strokeHitsPoint(element, point);
    if (element.kind === "text") return pointInBounds(point, elementBounds(element));

    const { from, to } = element;
    if (element.shape === "line" || element.shape === "arrow") return distanceToSegment(point, from, to) <= Math.max(10, element.size);
    const outline = shapeOutline(element.shape, from, to);
    if (outline) {
        // 多边形同样是「只有描边、没有填充」：只认轮廓附近，点内部空白不选中。
        return distanceToOutline(point, outline, true) <= Math.max(10, element.size);
    }
    // 矩形/椭圆只有描边、没有填充：点正中空白处不该选中它，所以只在「靠近边框」时命中。
    const rect = { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), width: Math.abs(to.x - from.x), height: Math.abs(to.y - from.y) };
    const near = Math.max(10, element.size);
    const insideOuter = point.x >= rect.x - near && point.x <= rect.x + rect.width + near && point.y >= rect.y - near && point.y <= rect.y + rect.height + near;
    if (!insideOuter) return false;
    const insideInner = point.x >= rect.x + near && point.x <= rect.x + rect.width - near && point.y >= rect.y + near && point.y <= rect.y + rect.height - near;
    if (!insideInner) return true;
    if (element.shape === "rect") return false;
    const radiusX = Math.max(1, rect.width / 2);
    const radiusY = Math.max(1, rect.height / 2);
    const normalized = ((point.x - (rect.x + radiusX)) / radiusX) ** 2 + ((point.y - (rect.y + radiusY)) / radiusY) ** 2;
    return Math.abs(normalized - 1) < 0.35;
}

function pointInBounds(point: Point, bounds: Bounds) {
    return point.x >= bounds.x && point.x <= bounds.x + bounds.width && point.y >= bounds.y && point.y <= bounds.y + bounds.height;
}

function distance(a: Point, b: Point) {
    return Math.hypot(a.x - b.x, a.y - b.y);
}

function distanceToSegment(point: Point, start: Point, end: Point) {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const lengthSquared = dx * dx + dy * dy;
    if (!lengthSquared) return distance(point, start);
    const ratio = Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared));
    return distance(point, { x: start.x + ratio * dx, y: start.y + ratio * dy });
}

function clamp(value: number, min: number, max: number) {
    return Math.min(max, Math.max(min, value));
}

// ---------------------------------------------------------------------------
// 导出
// ---------------------------------------------------------------------------

/**
 * 合成到白底并导出 PNG。
 *
 * 绘画层是透明底（橡皮靠 `destination-out`），直接导出会得到带 alpha 的图 ——
 * 白底 PNG 才是用户预期的「一张草图」，作为后续 AI 生成的参考图也更稳。
 *
 * 用 `toBlob` 而不是 `toDataURL`：PNG dataURL 是 base64，1024² 会膨胀成几 MB 的字符串，
 * 而 `uploadImage` 收 Blob，没有中间那层字符串转换。
 */
export function compositeToBlob(canvas: HTMLCanvasElement | null, size = 1024, background = "#ffffff"): Promise<Blob> {
    return new Promise((resolve, reject) => {
        if (!canvas) {
            reject(new Error("canvas-missing"));
            return;
        }
        const output = document.createElement("canvas");
        output.width = size;
        output.height = size;
        const context = output.getContext("2d");
        if (!context) {
            reject(new Error("context-missing"));
            return;
        }
        context.fillStyle = background;
        context.fillRect(0, 0, size, size);
        context.drawImage(canvas, 0, 0, size, size);
        output.toBlob((blob) => {
            if (blob) resolve(blob);
            else reject(new Error("blob-failed"));
        }, "image/png");
    });
}

/** 画布上是否有内容 —— 空画板时确认按钮该置灰、关闭/清空也不必二次确认。 */
export function hasContent(commands: DrawCommand[]) {
    return resolveElements(commands).length > 0;
}
