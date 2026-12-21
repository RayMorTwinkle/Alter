import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openSkills } from "../src/skill-store.ts";

const definition = (name: string, body = name) => `---\nname: ${name}\ndescription: ${name}\n---\n${body}\n`;
const clean: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(clean.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

it("flattens read-only skills, rejects writes, and removes disabled plugin copies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-flat-skills-")); clean.push(dir);
  const builtin = join(dir, "builtin"), plugin = join(dir, "plugin"), instance = join(dir, "instance");
  await mkdir(join(builtin, "alter"), { recursive: true });
  await mkdir(plugin, { recursive: true });
  await writeFile(join(builtin, "alter", "SKILL.md"), definition("alter", "system"));
  await mkdir(join(plugin, "remote"));
  await writeFile(join(plugin, "remote", "SKILL.md"), definition("remote", "plugin"));
  await mkdir(instance, { recursive: true });
  const skills = openSkills(builtin, instance, { disabledSkills: [], patch: vi.fn() });
  await skills.setPluginSkills("example", [join(plugin, "remote")]);
  expect((await skills.list()).skills).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "alter", source: "builtin", readonly: true }),
    expect.objectContaining({ name: "remote", source: "plugin", pluginId: "example", readonly: true }),
  ]));
  expect(await readFile(join(instance, "skills", "remote", "SKILL.md"), "utf8")).toContain("plugin");
  await expect(skills.put("remote", definition("remote", "changed"))).rejects.toThrow("这是只读技能，可以复制成新名字再改");
  await skills.setPluginSkills("example");
  await expect(readFile(join(instance, "skills", "remote", "SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("migrates a legacy same-name user skill and keeps history for writable skills only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-flat-migrate-")); clean.push(dir);
  const builtin = join(dir, "builtin"), instance = join(dir, "instance");
  await mkdir(join(builtin, "lookup"), { recursive: true });
  await mkdir(join(instance, "skills", "lookup"), { recursive: true });
  await writeFile(join(builtin, "lookup", "SKILL.md"), definition("lookup", "builtin"));
  await writeFile(join(instance, "skills", "lookup", "SKILL.md"), definition("lookup", "mine"));
  const skills = openSkills(builtin, instance, { disabledSkills: [], patch: vi.fn() });
  await skills.refresh();
  expect(await skills.read("lookup")).toBe("builtin\n");
  expect(await skills.read("lookup-mine")).toBe("mine\n");
  expect((await skills.list()).skills).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "lookup", source: "builtin", readonly: true }),
    expect.objectContaining({ name: "lookup-mine", source: "mine", readonly: false }),
  ]));
  const entries = await readdir(join(instance, "skills"));
  expect(entries).toContain(".readonly.json");
});
