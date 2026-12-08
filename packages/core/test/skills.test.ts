import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage as say, fauxProvider, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it, vi } from "vitest";
import { openAlter } from "../src/main.ts";
import { AgentDoc, context, MemoryStorage } from "../src/runtime.ts";
import { loadSkills, skillInstructions } from "../src/skills.ts";

let dir: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function skill(name: string, text: string) {
  const folder = join(dir!, name);
  await mkdir(folder);
  await writeFile(join(folder, "SKILL.md"), text);
}

it("loads YAML metadata for the catalog, skips malformed skills, and omits an empty catalog", async () => {
  dir = await mkdtemp(join(tmpdir(), "alter-skills-"));
  vi.stubEnv("ALTER_SKILLS_DIR", dir);
  expect(skillInstructions(await loadSkills())).toBe("");
  await skill("lookup", "---\r\nname: lookup\r\ndescription: >-\r\n  查找资料\r\n  供主会话使用\r\n---\r\n# 查找步骤\r\n");
  await skill("invalid", "---\nname: [\n---\n正文");
  await skill("wrong", "---\nname: lookup\ndescription: 不应覆盖\n---\n正文");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const skills = await loadSkills();
  expect(skillInstructions(skills)).toBe("\n可用技能：lookup — 查找资料 供主会话使用。符合描述时先用 read_skill 读取步骤再做。");
  expect(skills.get("lookup")?.body).toBe("# 查找步骤\r\n");
  expect(warn).toHaveBeenCalledTimes(2);
});

it("advertises only metadata and lets the main session read skill steps without approval", async () => {
  dir = await mkdtemp(join(tmpdir(), "alter-skills-"));
  vi.stubEnv("ALTER_SKILLS_DIR", dir);
  await skill("lookup", "---\nname: lookup\ndescription: 查找资料\n---\n# 查找步骤\n");
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const outputs: [string, boolean][] = [];
  faux.setResponses([
    say(fauxToolCall("read_skill", { name: "lookup" }), { stopReason: "toolUse" }),
    ({ messages }) => {
      const last = messages.findLast(message => message.role === "toolResult")!;
      outputs.push([contentText(last.content), last.isError]);
      return say(fauxToolCall("read_skill", { name: "../lookup" }), { stopReason: "toolUse" });
    },
    ({ messages }) => {
      const last = messages.findLast(message => message.role === "toolResult")!;
      outputs.push([contentText(last.content), last.isError]);
      return say("完成");
    },
  ]);
  const app = await openAlter(new MemoryStorage(), models, { provider: "faux", modelId: "faux-1" });
  try {
    const agent = await app.harness.snapshot(AgentDoc, app.main.id, context);
    expect(agent?.instructions).toContain("lookup — 查找资料");
    expect(agent?.instructions).not.toContain("查找步骤");
    const message = await app.main.submit({ type: "input", content: "查找资料" }, context);
    expect((await message.wait(context)).status).toBe("done");
    expect(outputs).toEqual([["# 查找步骤\n", false], ["没有这个技能。", true]]);
  } finally { await app.close(); }
});

it.each([false, true])("gates Markdown attachments by instance role (admin %s)", async admin => {
  dir = await mkdtemp(join(tmpdir(), "alter-skills-"));
  vi.stubEnv("ALTER_SKILLS_DIR", dir);
  vi.stubEnv("ALTER_ROLE", admin ? "admin" : "user");
  await skill("alter", "---\nname: alter\ndescription: 使用 Alter\nadmin_files: [self-dev.md]\n---\n说明\n");
  await writeFile(join(dir, "alter", "guide.md"), "公开指引");
  await writeFile(join(dir, "alter", "self-dev.md"), "管理指引");
  await symlink("self-dev.md", join(dir, "alter", "link.md"));
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const files = ["guide.md", "self-dev.md", "../alter/self-dev.md", "link.md"];
  const outputs: string[] = [];
  const call = (file: string) => say(fauxToolCall("read_skill", { name: "alter", file }), { stopReason: "toolUse" });
  faux.setResponses([call(files[0]!), ...files.map<FauxResponseStep>((_, i) => ({ messages }) => {
    outputs.push(contentText(messages.findLast(message => message.role === "toolResult")!.content));
    return files[i + 1] ? call(files[i + 1]!) : say("完成");
  })]);
  const app = await openAlter(new MemoryStorage(), models, { provider: "faux", modelId: "faux-1" });
  try {
    const message = await app.main.submit({ type: "input", content: "读取技能附件" }, context);
    expect((await message.wait(context)).status).toBe("done");
    expect(outputs).toEqual(["公开指引", admin ? "管理指引" : "没有这个技能文件。", "没有这个技能文件。", "没有这个技能文件。"]);
  } finally { await app.close(); }
});
