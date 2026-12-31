// 本地多源技能扫描：读取各 Agent 安装目录下的 <name>/SKILL.md（Codex/Cursor/WorkBuddy 等），
// 为面板技能页提供与 codex skills 协议一致的列表/详情/增删改接口。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dataDir = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const disabledFile = join(dataDir, "skills-disabled.json");

export type SkillSource = { agent: string; dir: string };

export type LocalSkill = {
    dir: string;
    agent: string;
    name: string;
    description: string;
    shortDescription: string | null;
    defaultPrompt: string | null;
    displayName: string | null;
    body: string;
    mtime: number;
};

export function skillSources(): SkillSource[] {
    const home = homedir();
    return [
        { agent: "codex", dir: join(home, ".codex", "skills") },
        { agent: "cursor", dir: join(home, ".cursor", "skills") },
        { agent: "workbuddy", dir: join(home, ".workbuddy", "skills") },
    ].filter((source) => existsSync(source.dir));
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
    if (!match) return { meta: {}, body: raw.trim() };
    const meta: Record<string, string> = {};
    const lines = match[1].split(/\r?\n/);
    let key = "";
    let value = "";
    let multi = false;
    for (const line of lines) {
        if (multi) {
            if (/^\s+/.test(line)) {
                value += ` ${line.trim()}`;
                continue;
            }
            meta[key] = value.trim();
            key = "";
            multi = false;
        }
        const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
        if (!kv) continue;
        key = kv[1];
        value = kv[2];
        if (value === "|" || value === ">") {
            multi = true;
            value = "";
            continue;
        }
        meta[key] = value.replace(/^["']+|["']+$/g, "");
        key = "";
    }
    if (key) meta[key] = value.trim();
    return { meta, body: raw.slice(match[0].length).trim() };
}

function readDisabled(): Set<string> {
    try {
        const list = JSON.parse(readFileSync(disabledFile, "utf8")) as string[];
        return new Set(Array.isArray(list) ? list : []);
    } catch {
        return new Set();
    }
}

function writeDisabled(disabled: Set<string>) {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(disabledFile, JSON.stringify([...disabled], null, 2));
}

function scanSource(source: SkillSource): LocalSkill[] {
    const skills: LocalSkill[] = [];
    let entries: string[] = [];
    try {
        entries = readdirSync(source.dir).filter((entry) => {
            const skillFile = join(source.dir, entry, "SKILL.md");
            return existsSync(skillFile) && statSync(join(source.dir, entry)).isDirectory();
        });
    } catch {
        return skills;
    }
    for (const entry of entries) {
        try {
            const dir = join(source.dir, entry);
            const raw = readFileSync(join(dir, "SKILL.md"), "utf8");
            const { meta, body } = parseFrontmatter(raw);
            skills.push({
                dir,
                agent: source.agent,
                name: (meta.name || entry).trim(),
                description: (meta.description || "").trim(),
                shortDescription: (meta.shortDescription || "").trim() || null,
                defaultPrompt: (meta.defaultPrompt || "").trim() || null,
                displayName: (meta.displayName || "").trim() || null,
                body,
                mtime: statSync(join(dir, "SKILL.md")).mtimeMs,
            });
        } catch {
            // 单个技能解析失败不影响整体列表
        }
    }
    return skills;
}

export function listLocalSkills(): LocalSkill[] {
    const seen = new Set<string>();
    const skills: LocalSkill[] = [];
    for (const source of skillSources()) {
        for (const skill of scanSource(source)) {
            if (seen.has(skill.name)) continue;
            seen.add(skill.name);
            skills.push(skill);
        }
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name));
}

function toSummary(skill: LocalSkill, disabled: Set<string>) {
    return {
        name: skill.name,
        description: skill.description,
        shortDescription: skill.shortDescription,
        interface: { displayName: skill.displayName, shortDescription: skill.shortDescription, defaultPrompt: skill.defaultPrompt },
        path: skill.dir,
        scope: "user",
        enabled: !disabled.has(skill.name),
        managed: true,
    };
}

export function skillsListResponse() {
    const disabled = readDisabled();
    return { ok: true, data: listLocalSkills().map((skill) => toSummary(skill, disabled)), errors: [] };
}

function findSkill(name: string): LocalSkill | null {
    return listLocalSkills().find((skill) => skill.name === name) || null;
}

export function skillDetailResponse(name: string) {
    const skill = findSkill(name);
    if (!skill) return { ok: false, error: "skill not found" };
    return {
        ok: true,
        data: {
            name: skill.name,
            description: skill.description,
            instructions: skill.body,
            interface: { displayName: skill.displayName, shortDescription: skill.shortDescription, defaultPrompt: skill.defaultPrompt },
            path: skill.dir,
            managed: true,
            revision: String(skill.mtime),
        },
    };
}

function frontmatterText(input: { name: string; description: string; interface?: { displayName?: string | null; shortDescription?: string | null; defaultPrompt?: string | null } | null }) {
    const lines = ["---", `name: ${input.name}`, `description: ${input.description}`];
    if (input.interface?.displayName) lines.push(`displayName: ${input.interface.displayName}`);
    if (input.interface?.shortDescription) lines.push(`shortDescription: ${input.interface.shortDescription}`);
    if (input.interface?.defaultPrompt) lines.push(`defaultPrompt: ${input.interface.defaultPrompt}`);
    lines.push("---");
    return lines.join("\n");
}

export function createSkill(input: { name?: string; description: string; instructions: string; interface?: { displayName?: string | null; shortDescription?: string | null; defaultPrompt?: string | null } | null }) {
    const name = (input.name || "").trim();
    if (!name || !/^[A-Za-z0-9_-]+$/.test(name)) return { ok: false, error: "skill name must use letters, numbers, - or _" };
    if (findSkill(name)) return { ok: false, error: `skill already exists: ${name}` };
    const primary = skillSources()[0] || { agent: "codex", dir: join(homedir(), ".codex", "skills") };
    const dir = join(primary.dir, name);
    mkdirSync(dir, { recursive: true });
    const text = `${frontmatterText({ name, description: input.description, interface: input.interface })}\n\n${input.instructions}\n`;
    writeFileSync(join(dir, "SKILL.md"), text);
    return skillDetailResponse(name);
}

export function updateSkill(name: string, input: { description?: string; instructions?: string; interface?: { displayName?: string | null; shortDescription?: string | null; defaultPrompt?: string | null } | null }) {
    const skill = findSkill(name);
    if (!skill) return { ok: false, error: "skill not found" };
    const description = input.description ?? skill.description;
    const instructions = input.instructions ?? skill.body;
    const inter = input.interface ?? { displayName: skill.displayName, shortDescription: skill.shortDescription, defaultPrompt: skill.defaultPrompt };
    const text = `${frontmatterText({ name, description, interface: inter })}\n\n${instructions}\n`;
    writeFileSync(join(skill.dir, "SKILL.md"), text);
    return skillDetailResponse(name);
}

export function deleteSkill(name: string) {
    const skill = findSkill(name);
    if (!skill) return { ok: false, error: "skill not found" };
    rmSync(skill.dir, { recursive: true, force: true });
    const disabled = readDisabled();
    disabled.delete(name);
    writeDisabled(disabled);
    return { ok: true };
}

export function setSkillEnabled(name: string, enabled: boolean) {
    const disabled = readDisabled();
    if (enabled) disabled.delete(name);
    else disabled.add(name);
    writeDisabled(disabled);
    return { ok: true };
}
