/**
 * 生成成功后把原图静默预取进浏览器缓存，用户双击查看（灯箱）时直接命中、秒开。
 *
 * 只对服务端原图（`/api/fs/raw/<id>`）生效：这类响应是
 * `Cache-Control: private, max-age=86400`（浏览器缓存 24h、CF 边缘不缓存），所以「同一张新图
 * 第一次查看」本来必须由浏览器现拉一次；提前预取，就把这次现拉挪到用户还在看画布的空档，
 * 等他双击时已经命中缓存。**原图字节不做任何改动、不重编码、不压缩** —— 预取的就是原封不动的原图。
 *
 * 触发来源（2026-11-24 提速 P0 之后）：
 *   - 生图成功后立即预取那一张（`prefetchOriginalImage`，插队到最前）；
 *   - 鼠标在某张图上停住（hover，约 180ms）预取那一张（canvas-node.tsx），覆盖「灯箱首开」；
 *   - 视口停住只兜底热「离中心最近 1 张」（`prefetchViewportOriginalImages([one])`），不再批量排 8 张
 *     —— 外网链路上行/回源实测常在 0.4~2MB/s 抖动，批量后台预取会把链路占满、反噬用户当下操作。
 *
 * blob:/data: 等地址不预取（本来就在本机，无需网络）；预取失败完全静默，不影响任何功能与 UI。
 */
import { hasLocalImageOrInFlight } from "@/lib/canvas/canvas-network-priority";

const RAW_PREFIX = "/api/fs/raw/";
// 批量生成时避免一次把上行打满：排队、最多 2 个并发。现代浏览器对后台图片请求本身也会让路。
const MAX_CONCURRENT = 2;
// 队列一次最多容纳这么多条（上传兜底上限）。当前视口空转只传「最近 1 张」（见
// project.tsx 的视口预热 effect），精确预热由 hover 触发的单张 prefetchOriginalImage 负责，
// 所以这个上限平时远用不满；保留它只是为了任何调用方一次塞太多时有个闸。
const MAX_PER_BURST = 8;
const queue: string[] = [];
const scheduled = new Set<string>();
let active = 0;

/**
 * 是不是「服务端原图」形态的地址 —— 也就是本地 IndexedDB 没命中、双击时必须现拉的那一批。
 * 写成类型守卫：调用点判完就能直接把 content 当 string 用。
 */
export function isServerOriginalUrl(value?: string): value is string {
    return Boolean(value && value.startsWith(RAW_PREFIX));
}

function pump() {
    while (active < MAX_CONCURRENT && queue.length) {
        const url = queue.shift()!;
        active += 1;
        const img = new Image();
        const finish = () => {
            active -= 1;
            scheduled.delete(url);
            pump();
        };
        img.onload = finish;
        img.onerror = finish;
        img.decoding = "async";
        img.src = url;
    }
}

/** 预取一张原图进浏览器缓存（仅 `/api/fs/raw/` 形态；已在本地缓存或在途拉取时跳过，避免外网双拉）。 */
export function prefetchOriginalImage(url?: string) {
    const value = String(url || "").trim();
    if (!isServerOriginalUrl(value) || scheduled.has(value) || hasLocalImageOrInFlight(value)) return;
    scheduled.add(value);
    // 插队到最前：刚生成的那张是用户最可能马上去看的，不该排在视口预热之后。
    queue.unshift(value);
    pump();
}

/**
 * 按「用户现在看哪儿」预热一批原图（视口内、按离视口中心由近到远传入）。
 *
 * 为什么需要这一个入口：原来只有生图成功后调一次 `prefetchOriginalImage`，覆盖面就仅限
 * 「本次会话新造的那几张」。而双击要看的大部分是画布上早就存在的图 —— 实测这个 origin 的
 * IndexedDB 只有 2.9GB，库里光生图产物就有 22.2GB，所以那批图第一次双击必然现拉整份原图。
 * 触发时机从「只在生成时」挪到「视口停住时」，字节一个不改，覆盖的正是没被热过的那一批。
 *
 * 每轮重排队列：已经滚出视口的排队项撤掉（继续传等于浪费上行），但**在途的不撤** ——
 * 下到一半掐断等于那一趟白跑。
 */
export function prefetchViewportOriginalImages(urls: string[]) {
    // queue 里只有还没起跑的（起跑的已经 shift 出去了），所以撤它们不会掐断在途下载。
    for (const url of queue) scheduled.delete(url);
    queue.length = 0;
    for (const raw of urls) {
        if (queue.length >= MAX_PER_BURST) break;
        const value = String(raw || "").trim();
        if (!isServerOriginalUrl(value) || scheduled.has(value) || hasLocalImageOrInFlight(value)) continue;
        scheduled.add(value);
        queue.push(value);
    }
    pump();
}
