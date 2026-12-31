import JSZip from "jszip";

import type { SkillCategory } from "@/lib/agent/builtin-skills";

export type SkillPackageFile = {
    path: string;
    content: string;
};

export type ParsedImportedSkill = {
    name: string;
    description?: string;
    category?: SkillCategory;
    coverUrl?: string;
    content: string;
    files?: SkillPackageFile[];
};

/**
 * 解析标准 SKILL.md 的 YAML Frontmatter（name / description / category / cover）与正文。
 */
export function parseSkillMarkdown(raw: string, fallbackName = ""): ParsedImportedSkill {
    const normalized = raw.replace(/\r\n/g, "\n").trim();
    let name = fallbackName.replace(/\.(md|markdown|skill|zip)$/i, "").trim();
    let description = "";
    let category: SkillCategory | undefined;
    let coverUrl = "";
    let body = normalized;

    const fmMatch = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
    if (fmMatch) {
        const yaml = fmMatch[1];
        body = fmMatch[2].trim();
        const readField = (key: string) => {
            const m = new RegExp(`^${key}:\\s*(.+)$`, "m").exec(yaml);
            if (!m) return "";
            const value = m[1].trim();
            if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
                return value.slice(1, -1).replace(/''/g, "'");
            }
            if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
                // 兼容旧版导出的 JSON 转义写法
                try {
                    const decoded: unknown = JSON.parse(value);
                    return typeof decoded === "string" ? decoded : value.slice(1, -1);
                } catch {
                    return value.slice(1, -1);
                }
            }
            return value;
        };
        const yamlName = readField("name");
        const yamlDesc = readField("description");
        const yamlCat = readField("category") as SkillCategory;
        const yamlCover = readField("cover") || readField("coverUrl");
        if (yamlName) name = yamlName;
        if (yamlDesc) description = yamlDesc;
        if (["portrait", "poster", "product", "workflow", "aesthetic", "custom"].includes(yamlCat)) {
            category = yamlCat;
        }
        if (/^https?:\/\//i.test(yamlCover)) coverUrl = yamlCover;
    }

    if (!name) {
        const h1 = /^#\s+(.+)$/m.exec(body);
        if (h1) name = h1[1].trim();
    }

    // 若从 GoodCase 等案例库导入且没有指定封面，自动抓取文内首个外链图片作封面
    if (!coverUrl) {
        const imgMatch = /https?:\/\/[^\s)"']+\.(?:png|jpe?g|webp)/i.exec(normalized);
        if (imgMatch) coverUrl = imgMatch[0];
    }

    return {
        name: (name || "未命名技能").slice(0, 40),
        ...(description ? { description: description.slice(0, 140) } : {}),
        ...(category ? { category } : {}),
        ...(coverUrl ? { coverUrl } : {}),
        content: body || normalized,
    };
}

/**
 * 支持直接导入 `.md` / `.markdown` 或 `.skill`（ZIP 包，自动提取 SKILL.md 与 references/*.md）。
 */
export async function parseImportedSkillFile(file: File): Promise<ParsedImportedSkill> {
    const lower = file.name.toLowerCase();
    if (lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".txt")) {
        const text = await file.text();
        const parsed = parseSkillMarkdown(text, file.name);
        return {
            ...parsed,
            files: [{ path: "SKILL.md", content: text }],
        };
    }

    if (lower.endsWith(".skill") || lower.endsWith(".zip")) {
        const zip = await JSZip.loadAsync(await file.arrayBuffer());
        const entries = Object.values(zip.files).filter((entry) => !entry.dir);
        const skillEntry =
            entries.find((entry) => /(^|\/)SKILL\.md$/i.test(entry.name)) ||
            entries.find((entry) => /\.md$/i.test(entry.name));
        if (!skillEntry) {
            throw new Error("压缩包内未找到 SKILL.md 文件");
        }
        const mainRaw = await skillEntry.async("string");
        const parsed = parseSkillMarkdown(mainRaw, file.name);

        const readableEntries = entries
            .filter((entry) => /\.(md|markdown|txt|json|ya?ml)$/i.test(entry.name))
            .slice(0, 24);
        const files: SkillPackageFile[] = [];
        for (const entry of readableEntries) {
            const text = await entry.async("string");
            const normalizedPath = entry.name.replace(/^\/+/, "");
            files.push({
                path: entry === skillEntry ? "SKILL.md" : normalizedPath,
                content: text.slice(0, 16000),
            });
        }
        files.sort((a, b) => (a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path.localeCompare(b.path)));

        const refEntries = entries
            .filter((entry) => entry.name !== skillEntry.name && /references\/.*\.md$/i.test(entry.name))
            .slice(0, 2);
        const refParts: string[] = [];
        for (const ref of refEntries) {
            const refText = (await ref.async("string")).trim();
            if (refText) {
                refParts.push(`## 参考资料（${ref.name.split("/").pop()}）\n\n${refText.slice(0, 2400)}`);
            }
        }
        const combined = refParts.length ? `${parsed.content}\n\n---\n\n${refParts.join("\n\n")}` : parsed.content;
        const coverMatch = !parsed.coverUrl ? /https?:\/\/[^\s)"']+\.(?:png|jpe?g|webp)/i.exec(combined) : null;
        return {
            ...parsed,
            ...(coverMatch ? { coverUrl: coverMatch[0] } : {}),
            content: combined,
            files,
        };
    }

    throw new Error("仅支持导入 .skill / .zip 或 .md 文件");
}
