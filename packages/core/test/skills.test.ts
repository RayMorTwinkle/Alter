import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage as say, fauxProvider, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it, vi } from "vitest";
import { openAlter } from "../src/main.ts";
import { context, MemoryStorage } from "../src/runtime.ts";
import { openSkills } from "../src/skill-store.ts";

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
  const skills = openSkills(dir, undefined, false, { disabledSkills: [], patch: vi.fn() });
  expect(await skills.instructions()).toBe("");
  await skill("lookup", "---\r\nname: lookup\r\ndescription: >-\r\n  查找资料\r\n  供主会话使用\r\n---\r\n# 查找步骤\r\n");
  await skill("invalid", "---\nname: [\n---\n正文");
  await skill("wrong", "---\nname: lookup\ndescription: 不应覆盖\n---\n正文");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await skills.instructions()).toBe("\n可用技能：lookup — 查找资料 供主会话使用。符合描述时先用 read_skill 读取步骤再做。");
  expect(await skills.read("lookup")).toBe("# 查找步骤\r\n");
  expect(warn).toHaveBeenCalledTimes(2);
});

it("registers multiple plugin skill directories and copies only visible attachments", async () => {
  dir = await mkdtemp(join(tmpdir(), "alter-plugin-skills-"));
  const instance = join(dir, "instance");
  await mkdir(instance);
  await skill("lookup", "---\nname: lookup\ndescription: Lookup\nadmin_files: [secret.md]\n---\nSteps\n");
  await skill("setup", "---\nname: setup\ndescription: Setup\n---\nSetup steps\n");
  await skill("undeclared", "---\nname: undeclared\ndescription: Undeclared\n---\nOther steps\n");
  const lookup = join(dir, "lookup");
  await writeFile(join(lookup, "guide.md"), "Guide");
  await writeFile(join(lookup, "secret.md"), "Secret");
  const skills = openSkills(join(dir, "builtin"), instance, false, { disabledSkills: [], patch: vi.fn() });
  await skills.setPluginSkills("example", [lookup, join(dir, "setup")]);
  expect((await skills.list()).skills).toMatchObject([
    { name: "lookup", source: "builtin", pluginId: "example", files: ["guide.md"] },
    { name: "setup", source: "builtin", pluginId: "example", files: [] },
  ]);
  expect(await skills.read("lookup", "guide.md")).toBe("Guide");
  expect(await skills.read("lookup", "secret.md")).toBeUndefined();
  expect(await skills.copy("lookup")).toMatchObject({ source: "user", overrides: true, files: ["guide.md"] });
  await skills.setPluginSkills("example");
  expect((await skills.list()).skills).toMatchObject([{ name: "lookup", source: "user", overrides: false }]);
  expect(await skills.read("lookup", "guide.md")).toBe("Guide");
  await expect(readFile(join(instance, "skills", "lookup", "secret.md"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("advertises only metadata and lets the main session read skill steps without approval", async () => {
  dir = await mkdtemp(join(tmpdir(), "alter-skills-"));
  vi.stubEnv("ALTER_SKILLS_DIR", dir);
  await skill("lookup", "---\nname: lookup\ndescription: 查找资料\n---\n# 查找步骤\n");
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const outputs: [string, boolean][] = [];
  let catalog: string | null | undefined;
  faux.setResponses([
    ({ messages }) => {
      catalog = messages.find(message => message.role === "system")?.sections?.skills;
      return say(fauxToolCall("read_skill", { name: "lookup" }), { stopReason: "toolUse" });
    },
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
    const message = await app.main.submit({ type: "input", content: "查找资料" }, context);
    expect((await message.wait(context)).status).toBe("done");
    expect(catalog).toContain("lookup — 查找资料");
    expect(catalog).not.toContain("查找步骤");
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

it("hot loads overrides, invalid skills and disabled settings into the main prompt and mounted export", async () => {
  dir = await mkdtemp(join(tmpdir(), "alter-live-skills-"));
  const builtin = join(dir, "builtin"), data = join(dir, "instance");
  const definition = (name: string, description: string, extra = "") =>
    `---\nname: ${name}\ndescription: ${description}\n${extra}---\n${description} steps\n`;
  vi.stubEnv("ALTER_SKILLS_DIR", builtin);
  vi.stubEnv("ALTER_ROLE", "user");
  await mkdir(join(builtin, "alter"), { recursive: true });
  await mkdir(join(builtin, "lookup"), { recursive: true });
  await writeFile(join(builtin, "alter", "SKILL.md"), definition("alter", "System"));
  await writeFile(join(builtin, "lookup", "SKILL.md"), definition("lookup", "Builtin"));
  await mkdir(data);
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 5 }, () => say("完成")));
  const app = await openAlter(new MemoryStorage(), models, { provider: "faux", modelId: "faux-1" }, undefined, {}, { dataDir: data });
  try {
    const current = join(data, "node-skills", "current");
    const catalog = async () => {
      const turn = await app.main.submit({ type: "input", content: "查看技能目录" }, context);
      expect((await turn.wait(context)).status).toBe("done");
      const last = (await app.main.context(context)).messages.findLast(m => m.role === "system" && m.sections?.skills !== undefined);
      return last?.role === "system" ? last.sections?.skills : undefined;
    };
    expect(await catalog()).toContain("lookup — Builtin");
    expect(await readFile(join(current, "lookup", "SKILL.md"), "utf8")).toContain("Builtin steps");
    const user = join(data, "skills");
    await mkdir(join(user, "lookup", "scripts"), { recursive: true });
    await mkdir(join(user, "alter"));
    await mkdir(join(user, "broken"));
    await writeFile(join(user, "alter", "SKILL.md"), definition("alter", "Forged"));
    await writeFile(join(user, "broken", "SKILL.md"), definition("other", "Wrong name"));
    await writeFile(join(user, "lookup", "SKILL.md"), definition("lookup", "Override", "admin_files: [secret.md]\n"));
    await writeFile(join(user, "lookup", "secret.md"), "restricted");
    await writeFile(join(user, "lookup", "scripts", "run.sh"), "echo hello");
    const updated = await catalog();
    expect(updated).toContain("lookup — Override");
    expect(updated).toContain("alter — System");
    expect(updated).not.toContain("broken");
    expect((await app.skills.list()).skills).toMatchObject([
      { name: "alter", source: "builtin", locked: true, enabled: true },
      { name: "broken", source: "user", error: expect.stringContaining("name") },
      { name: "lookup", overrides: true, files: ["scripts/run.sh"], updatedBy: null },
    ]);
    expect(await app.skills.read("lookup")).toBe("Override steps\n");
    expect(await readFile(join(current, "lookup", "scripts", "run.sh"), "utf8")).toBe("echo hello");
    await expect(readFile(join(current, "lookup", "secret.md"))).rejects.toMatchObject({ code: "ENOENT" });
    const userYaml = join(data, "config", "user.yaml");
    await writeFile(userYaml, "skills:\n  disabled: [lookup]\n");
    expect(await catalog()).not.toContain("lookup");
    expect(await app.skills.read("lookup")).toBeUndefined();
    await expect(readFile(join(current, "lookup", "SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(userYaml, "skills: { disabled: [alter] }\n");
    expect(app.settings.validateUserFile()).toContain("Invalid skills.disabled");
    const last = await catalog();
    expect(last).toContain("alter — System");
    expect(last).not.toContain("lookup");
  } finally { await app.close(); }
});
