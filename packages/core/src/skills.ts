import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { obj, str } from "@earendil-works/pi-schema";
import { parse } from "yaml";
import { defineTool, reply } from "./runtime.ts";

type Skill = { description: string; body: string };

export async function loadSkills(dir = process.env.ALTER_SKILLS_DIR?.trim() || fileURLToPath(new URL("../../../skills", import.meta.url))) {
  const skills = new Map<string, Skill>();
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") console.warn("Could not scan skills", error.code);
    return [];
  });
  for (const entry of entries.filter(entry => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    try {
      const content = await readFile(join(dir, entry.name, "SKILL.md"), "utf8");
      const parts = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)([\s\S]*)$/m.exec(content);
      if (!parts || parts.index !== 0) throw new Error("Missing frontmatter");
      const meta = parse(parts[1]!, { maxAliasCount: 0, logLevel: "silent" });
      if (meta?.name !== entry.name || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(meta.name) ||
          typeof meta.description !== "string" || !meta.description.trim()) throw new Error("Invalid skill metadata");
      skills.set(meta.name, { description: meta.description.trim().replace(/\s+/g, " "), body: parts[2]! });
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

export function readSkillTool(skills: Map<string, Skill>) {
  return defineTool({
    name: "read_skill", description: "按目录中的名称读取技能步骤。", parameters: obj({ name: str() }), replay: "safe",
    async execute({ name }) {
      const skill = skills.get(name);
      return skill ? reply(skill.body) : reply("没有这个技能。", true);
    },
  });
}
