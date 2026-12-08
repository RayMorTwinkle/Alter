import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { parse } from "yaml";
import { defineTool, reply } from "./runtime.ts";

type Skill = { description: string; body: string; files: Map<string, { text: string; admin: boolean }> };
const validFile = (value: unknown): value is string => typeof value === "string" && /^(?!\.)[^/\\\0\r\n]+\.md$/.test(value) && value !== "SKILL.md";

export const skillsDirectory = () => resolve(process.env.ALTER_SKILLS_DIR?.trim() || fileURLToPath(new URL("../../../skills", import.meta.url)));
export async function loadSkills(dir = skillsDirectory(), admin = false) {
  const skills = new Map<string, Skill>();
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") console.warn("Could not scan skills", error.code);
    return [];
  });
  for (const entry of entries.filter(entry => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    try {
      const folder = join(dir, entry.name);
      const entries = await readdir(folder, { withFileTypes: true });
      if (!entries.some(file => file.name === "SKILL.md" && file.isFile())) continue;
      const content = await readFile(join(folder, "SKILL.md"), "utf8");
      const parts = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)([\s\S]*)$/m.exec(content);
      if (!parts || parts.index !== 0) throw new Error("Missing frontmatter");
      const meta = parse(parts[1]!, { maxAliasCount: 0, logLevel: "silent" });
      if (meta?.name !== entry.name || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(meta.name) ||
          typeof meta.description !== "string" || !meta.description.trim()) throw new Error("Invalid skill metadata");
      const restricted: unknown = meta.admin_files ?? [];
      if (!Array.isArray(restricted) || !restricted.every(validFile)) throw new Error("Invalid admin_files");
      const files = new Map<string, { text: string; admin: boolean }>();
      for (const file of entries) {
        const adminOnly = restricted.includes(file.name);
        if (!file.isFile() || !validFile(file.name) || (adminOnly && !admin)) continue;
        files.set(file.name, { text: await readFile(join(folder, file.name), "utf8"), admin: adminOnly });
      }
      skills.set(meta.name, { description: meta.description.trim().replace(/\s+/g, " "), body: parts[2]!, files });
    } catch {
      console.warn(`Skipping invalid skill ${JSON.stringify(entry.name)}`);
    }
  }
  return skills;
}

export function skillInstructions(skills: Map<string, Skill>) {
  if (!skills.size) return "";
  const catalog = [...skills].map(([name, { description }]) => `${name} — ${description}`).join(" | ");
  return `\n可用技能：${catalog}${/[。！？]$/.test(catalog) ? "" : "。"}符合描述时先用 read_skill 读取步骤再做。`;
}

export function readSkillTool(skills: Map<string, Skill>, admin = false) {
  return defineTool({
    name: "read_skill", description: "按目录中的名称读取技能步骤，可用 file 读取同目录的 Markdown 附件。",
    parameters: obj({ name: str(), file: opt(str()) }), replay: "safe",
    async execute({ name, file }) {
      const skill = skills.get(name);
      if (!skill) return reply("没有这个技能。", true);
      if (file === undefined) return reply(skill.body);
      const attachment = validFile(file) ? skill.files.get(file) : undefined;
      return attachment && (admin || !attachment.admin) ? reply(attachment.text) : reply("没有这个技能文件。", true);
    },
  });
}
