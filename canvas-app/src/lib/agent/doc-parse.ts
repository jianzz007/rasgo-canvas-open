import { t } from "i18next";

/**
 * 读文档功能（2026-10-14 高级开发工程师2 方案 + Chief 拍板）：
 * 浏览器侧附件化——用户亲手选文件，前端解析为纯文本，作为参考材料注入 agent 上下文。
 * 不做服务端读盘（无路径穿越/越权攻击面），input[type=file] 原生授权。
 *
 * 大小硬限：txt/md/csv/json/log 1MB、docx/xlsx 10MB、pdf 20MB；.doc 老格式不支持（拍板维持）。
 * 2026-10-25 扩格式（用户报「点开读不了想传的格式」）：纯文本家族 csv/json/log 零依赖直读；
 * xlsx 走 SheetJS 动态 import（同 pdfjs/mammoth 先例：不传该格式永不加载）按 sheet 转 csv 注入。
 * 解析依赖全部动态 import：pdfjs-dist（~300KB gzip）+ 其 worker（单独 asset）、mammoth（~100KB），
 * 用户不上传对应格式就永不加载，首包零增量（验收硬指标）。
 *
 * 长文档上下文预算（web-agent-runtime TURN_CONTEXT_CHAR_BUDGET=90k / long 200k）：
 * - 总闸：全部文档合计 ≤ 档位预算 50%，超出按序丢弃并显式提示（buildDocInjection 执行）；
 * - 单篇结构感知截断：md 抽标题大纲 + 头 40k + 尾 8k；pdf 按页截断。截断必带显式提示行。
 */

/** 单篇结构感知截断后正文上限（字符）。约 4 字符/token ≈ 12k token，占 standard 预算 50% 的 1/3。 */
// 单篇截断上限 38k（头 30k + 尾 8k）：必须 < 总闸 45k（standard 90k×50%），否则一篇截断完就顶破总闸、超序丢弃对第一篇失效。Chief 2026-10-14 裁定降单篇不抬总闸。
const DOC_SECTION_CHAR_LIMIT = 38_000;
/** md 截断保留的尾部字符数（文档结尾常有交付要求/附录等关键信息）。 */
const DOC_TAIL_CHARS = 8_000;
/** md 截断时抽大纲的最大标题行数。 */
const DOC_OUTLINE_MAX_LINES = 40;
/** 单篇 pdf 截断时的最大页数（按页截断用）。 */
const DOC_PDF_PAGE_LIMIT = 80;

export type DocAttachmentKind = "md" | "txt" | "pdf" | "docx" | "csv" | "json" | "log" | "xlsx" | "pptx";

export type ParsedDocument = {
    id: string;
    name: string;
    kind: DocAttachmentKind;
    /** 解析后的全文（已按类型做安全提取：仅纯文本，绝不 innerHTML）。 */
    content: string;
    /** 解析时字符数（截断前），供 UI 显示与预算提示。 */
    originalChars: number;
    /** true = 解析时被截断过（content < originalChars），注入时带提示行。 */
    truncated: boolean;
    /** 解析失败的 error 信息（存在时 content 为空，UI 提示后丢弃）。 */
    error?: string;
};

export const DOC_ACCEPT = ".pdf,.docx,.xlsx,.pptx,.md,.markdown,.txt,.csv,.json,.log";

/** 大小硬限（字节）。 */
export const DOC_SIZE_LIMITS: Record<DocAttachmentKind, number> = {
    md: 1024 * 1024,
    txt: 1024 * 1024,
    csv: 1024 * 1024,
    json: 1024 * 1024,
    log: 1024 * 1024,
    docx: 10 * 1024 * 1024,
    xlsx: 10 * 1024 * 1024,
    // pptx 30MB（2026-10-25 用户拍板）：PPT 内嵌图片普遍，10MB 很容易超；只解包读 XML 文本，
    // 实际内存占用与文件体积无关（zip 流式解包成员）。
    pptx: 30 * 1024 * 1024,
    pdf: 20 * 1024 * 1024,
};

export function resolveDocKind(name: string): DocAttachmentKind | null {
    const lower = (name || "").toLowerCase();
    if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "md";
    if (lower.endsWith(".txt")) return "txt";
    if (lower.endsWith(".csv")) return "csv";
    if (lower.endsWith(".json")) return "json";
    if (lower.endsWith(".log")) return "log";
    if (lower.endsWith(".pdf")) return "pdf";
    if (lower.endsWith(".docx")) return "docx";
    if (lower.endsWith(".xlsx")) return "xlsx";
    if (lower.endsWith(".pptx")) return "pptx";
    return null;
}

/**
 * 把字节数格式化成给人看的上限文案（2026-10-15 二把手拍板修正）。
 * 原实现 `Math.round(limit / 1024 / 1024)` 把 1048576B 显示成「1」，单位彻底丢失，
 * 用户看到「超过大小限制（1）」不知所谓。小于 1MB 的按 KB 显示（1024 KB），否则按 MB。
 */
export function formatDocSize(bytes: number): string {
    if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return `${bytes / 1024 / 1024} MB`;
    return `${Math.round(bytes / 1024)} KB`;
}

/** 按扩展名查大小硬限（字节）；未知扩展返回 null（调用方按不支持拒绝）。 */
export function docSizeLimit(name: string): number | null {
    const kind = resolveDocKind(name);
    return kind ? DOC_SIZE_LIMITS[kind] : null;
}

/**
 * 解析用户选中的文档文件为 ParsedDocument（纯前端，无网络请求）。
 * 拒绝理由（不支持/超限/解析失败）通过返回的 error 表达，调用方负责 UI 提示。
 */
export async function parseDocumentFile(file: File): Promise<ParsedDocument> {
    const id = `doc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const base = { id, name: file.name, kind: "txt" as DocAttachmentKind, content: "", originalChars: 0, truncated: false };
    const kind = resolveDocKind(file.name);
    if (!kind) {
        return { ...base, kind: "txt", error: t("agent.doc.unsupportedFormat", { name: file.name }) };
    }
    const limit = DOC_SIZE_LIMITS[kind];
    if (file.size > limit) {
        return { ...base, kind, error: t("agent.doc.tooLarge", { name: file.name, limit: formatDocSize(limit) }) };
    }
    try {
        if (kind === "md" || kind === "txt" || kind === "csv" || kind === "json" || kind === "log") {
            const text = await file.text();
            return finalizeDoc({ ...base, kind, content: text });
        }
        if (kind === "xlsx") {
            // SheetJS 动态 import（不上传 xlsx 永不加载）：逐 sheet 转 csv，带 sheet 名标题；
            // xls 老格式同一库也能读，但先按扩展名只放 xlsx（xls 二进制旧坑多，等真需求再开）。
            const XLSX = await import("xlsx");
            const workbook = XLSX.read(await file.arrayBuffer(), { type: "array" });
            const parts: string[] = [];
            for (const sheetName of workbook.SheetNames) {
                const csv = XLSX.utils.sheet_to_csv(workbook.Sheets[sheetName], { blankrows: false });
                if (csv.trim()) parts.push(workbook.SheetNames.length > 1 ? `## Sheet: ${sheetName}\n${csv}` : csv);
            }
            return finalizeDoc({ ...base, kind, content: parts.join("\n\n") });
        }
        if (kind === "pptx") {
            // pptx = zip + OOXML：每页一个 ppt/slides/slideN.xml，文本在 <a:t> 节点。
            // JSZip 动态 import（同 pdfjs/mammoth/xlsx 先例）；DOMParser 提取纯文本，绝不 innerHTML。
            // 只取正文页——备注页（notesSlides）常含讲稿，有真实需求再开。.ppt 老格式不可解（文案指引另存）。
            const { default: JSZip } = await import("jszip");
            const zip = await JSZip.loadAsync(await file.arrayBuffer());
            const slideMatcher = /^ppt\/slides\/slide(\d+)\.xml$/;
            const slideNumbers = Object.keys(zip.files)
                .map((name) => name.match(slideMatcher))
                .filter((match): match is RegExpMatchArray => Boolean(match))
                .map((match) => Number(match[1]))
                .sort((a, b) => a - b);
            const parser = new DOMParser();
            const pageTexts: string[] = [];
            for (const slideNumber of slideNumbers.slice(0, DOC_PDF_PAGE_LIMIT)) {
                const xml = await zip.file(`ppt/slides/slide${slideNumber}.xml`)?.async("text");
                if (!xml) continue;
                const doc = parser.parseFromString(xml, "application/xml");
                const text = Array.from(doc.getElementsByTagName("a:t")).map((node) => node.textContent || "").join(" ").trim();
                if (text) pageTexts.push(`[第 ${slideNumber} 页]\n${text}`);
            }
            return finalizeDoc({ ...base, kind, content: pageTexts.join("\n\n") });
        }
        if (kind === "docx") {
            // mammoth 只取纯文本（extractRawText），绝不走 convertToHtml/innerHTML，规避文档内 XSS。
            const mammoth = await import("mammoth");
            const result = await (mammoth as unknown as { extractRawText: (options: { buffer: ArrayBuffer }) => Promise<{ value: string; messages: unknown[] }> }).extractRawText({ buffer: await file.arrayBuffer() });
            return finalizeDoc({ ...base, kind, content: result.value || "" });
        }
        // pdf：pdfjs-dist 动态 import（~300KB gzip，不传 PDF 永不加载）。按页提取文本。
        const [pdfjs, workerUrl] = await Promise.all([
            import("pdfjs-dist"),
            import("pdfjs-dist/build/pdf.worker.min.mjs?url").then((mod) => mod.default),
        ]);
        // worker 必须显式配 workerSrc：pdf.js 4.x 内部 `_initialize()` 读到 false 的
        // `#isWorkerDisabled` 时会去 `PDFWorker.workerSrc` getter 取值，没配就直接抛
        // `No "GlobalWorkerOptions.workerSrc" specified.`（build/pdf.mjs:12412-12417）——
        // 2026-10-15 修：此前误以为 `useWorkerFetch:false` 会退回主线程解析，实际不会，
        // 导致所有 pdf 上传都失败。`?url` 由 Vite 打成独立 asset，不进主包、不连 CDN。
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
        const buffer = await file.arrayBuffer();
        const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false }).promise;
        const pageTexts: string[] = [];
        const pageCount = Math.min(doc.numPages, DOC_PDF_PAGE_LIMIT);
        for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
            const page = await doc.getPage(pageNumber);
            const textContent = await page.getTextContent();
            const pageText = textContent.items.map((item) => ("str" in item ? item.str : "")).join(" ").trim();
            if (pageText) pageTexts.push(`[第 ${pageNumber} 页]\n${pageText}`);
        }
        const scanned = pageTexts.length === 0;
        const content = pageTexts.join("\n\n");
        const result = finalizeDoc({ ...base, kind: "pdf", content: scanned ? t("agent.doc.pdfNoText") : content });
        // 超过页数上限的按截断计（后续页未读取）。
        if (doc.numPages > DOC_PDF_PAGE_LIMIT) {
            result.truncated = true;
            result.originalChars = content.length * Math.ceil(doc.numPages / DOC_PDF_PAGE_LIMIT);
        }
        return result;
    } catch (error) {
        // 2026-10-15 二把手拍板：底层异常原文多为 pdf.js/mammoth 的英文内部串，直接吐给用户没有可读性。
        // 用户可见文案改为统一的友好措辞，原始 detail 只进 console 留排查线索。
        const detail = error instanceof Error ? error.message : String(error);
        console.warn("[doc-parse] parse failed", { name: file.name, kind, detail });
        return { ...base, kind, error: t("agent.doc.parseFailed", { name: file.name }) };
    }
}

/** 统一收尾：记录原始字符数 + 超长时结构感知截断（md 抽大纲+头尾；其余按头尾）。 */
function finalizeDoc(doc: ParsedDocument): ParsedDocument {
    const originalChars = doc.content.length;
    if (originalChars <= DOC_SECTION_CHAR_LIMIT) return { ...doc, originalChars, truncated: false };
    if (doc.kind === "md") {
        const outline = extractMarkdownOutline(doc.content);
        const head = doc.content.slice(0, DOC_SECTION_CHAR_LIMIT - DOC_TAIL_CHARS - outline.length);
        const tail = doc.content.slice(-DOC_TAIL_CHARS);
        const content = `${outline}\n\n${t("agent.doc.truncatedNotice", { original: originalChars })}\n\n${head}\n\n…\n\n${tail}`;
        return { ...doc, originalChars, truncated: true, content };
    }
    const head = doc.content.slice(0, DOC_SECTION_CHAR_LIMIT - DOC_TAIL_CHARS);
    const tail = doc.content.slice(-DOC_TAIL_CHARS);
    const content = `${t("agent.doc.truncatedNotice", { original: originalChars })}\n\n${head}\n\n…\n\n${tail}`;
    return { ...doc, originalChars, truncated: true, content };
}

/** md 大纲：抽标题行（# 开头）+ 列表首行，最多 40 行，让模型知道全文结构。 */
function extractMarkdownOutline(content: string): string {
    const lines = content.split("\n");
    const outline: string[] = [];
    for (const line of lines) {
        const trimmed = line.trim();
        if (/^#{1,6}\s/.test(trimmed) || /^[-*]\s/.test(trimmed)) {
            outline.push(trimmed.slice(0, 80));
            if (outline.length >= DOC_OUTLINE_MAX_LINES) break;
        }
    }
    return outline.length ? `${t("agent.doc.outlinePrefix")}\n${outline.join("\n")}` : "";
}

/**
 * 构造注入文本（panel 发送链调用）：全部文档拼成 fenced <document> 块，附防 prompt 注入声明。
 * 总闸：合计 ≤ 档位预算 50%（budgetChars 传 resolveBudget(mode).contextBudget / 2），
 * 超出按序丢弃后续文档并显式提示（不静默）。
 * 返回 null = 无文档可注入。
 */
export function buildDocInjection(docs: ParsedDocument[], budgetChars: number): string | null {
    if (!docs.length) return null;
    const sections: string[] = [];
    const dropped: string[] = [];
    let used = 0;
    for (const doc of docs) {
        if (doc.error || !doc.content) continue;
        const section = `\n<document name="${doc.name}" chars="${doc.content.length}">\n${doc.content}\n</document>`;
        if (used + section.length > budgetChars) {
            dropped.push(doc.name);
            continue;
        }
        used += section.length;
        sections.push(section);
    }
    if (!sections.length) return dropped.length ? `${t("agent.doc.droppedAll", { count: dropped.length, names: dropped.join("、") })}` : null;
    const header = t("agent.doc.injectionHeader", { count: sections.length });
    const disclaimer = t("agent.doc.disclaimer");
    const dropNote = dropped.length ? `\n\n${t("agent.doc.dropped", { count: dropped.length, names: dropped.join("、") })}` : "";
    return `${header}\n${disclaimer}\n\`\`\`\n${sections.join("\n")}\n\`\`\`${dropNote}`;
}

/** 注入段落标题（供 panel 拼进 effectiveText 后由模型识别）。 */
export const DOC_INJECTION_MARKER = "DOCUMENTS";
