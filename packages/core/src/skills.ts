import { obj, opt, str } from "@earendil-works/pi-schema";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { parse } from "yaml";
import { defineTool, reply } from "./runtime.ts";

export const lockedSkill = "alter";
export const validSkillName = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
export const validSkillPath = (path: string) =>
  !/[\\:\x00-\x1f\x7f]/.test(path) && path.split("/").every(part => part && part !== "." && part !== "..");

export function parseSkill(name: string, content: string) {
  const parts = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)([\s\S]*)$/m.exec(content);
  if (!parts || parts.index !== 0) throw new Error("Missing SKILL.md frontmatter");
  let meta;
  try { meta = parse(parts[1]!, { maxAliasCount: 0, logLevel: "silent" }); }
  catch { throw new Error("Invalid skill YAML"); }
  if (!validSkillName(name) || meta?.name !== name) throw new Error("Skill frontmatter name must match its directory name");
  if (typeof meta.description !== "string" || !meta.description.trim()) throw new Error("Skill description is required");
  const restricted: unknown = meta.admin_files ?? [];
  if (!Array.isArray(restricted) || !restricted.every(path => typeof path === "string" && path !== "SKILL.md" && validSkillPath(path))) {
    throw new Error("Invalid admin_files");
  }
  return { description: meta.description.trim().replace(/\s+/g, " "), body: parts[2]!, restricted: restricted as string[] };
}

export function skillsDirectory() {
  const path = resolve(process.env.ALTER_SKILLS_DIR?.trim() || fileURLToPath(new URL("../../../skills", import.meta.url)));
  try { return realpathSync(path); }
  catch { return path; }
}

export function skillInstructions(skills: ReadonlyMap<string, { description: string }>) {
  if (!skills.size) return "";
  const catalog = [...skills].map(([name, { description }]) => `${name} — ${description}`).join(" | ");
  return `\n可用技能：${catalog}${/[。！？]$/.test(catalog) ? "" : "。"}符合描述时先用 read_skill 读取步骤再做。`;
}

export function readSkillTool(skills: {
  read(name: string, file?: string): Promise<string | undefined>;
}) {
  return defineTool({
    name: "read_skill", description: "按目录中的名称读取技能步骤，可用 file 读取技能内的 Markdown 附件。",
    parameters: obj({ name: str(), file: opt(str()) }), replay: "safe",
    async execute({ name, file }) {
      const content = await skills.read(name, file);
      return content === undefined ? reply(file === undefined ? "没有这个技能。" : "没有这个技能文件。", true) : reply(content);
    },
  });
}
