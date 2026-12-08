import { request } from "node:http";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { context, type CatalogItem, type PluginView } from "@alter/core";
import { afterEach, expect, it, vi } from "vitest";
import { say } from "../../core/test/fixtures/gateway.ts";
import { installedPlugins } from "../src/plugins.ts";
import { cleanup, setup } from "./web-fixture.ts";

const content = (name: string, body: string, admin = false) =>
  `---\nname: ${name}\ndescription: Use ${name}\n${admin ? "admin_files: [secret.md, private/notes.md]\n" : ""}---\n${body}\n`;

afterEach(() => vi.unstubAllEnvs());

async function fixture(admin = false) {
  const builtin = await mkdtemp(join(tmpdir(), "alter-builtin-skills-"));
  cleanup.push(() => rm(builtin, { recursive: true, force: true }));
  vi.stubEnv("ALTER_SKILLS_DIR", builtin);
  vi.stubEnv("ALTER_ROLE", admin ? "admin" : "user");
  await mkdir(join(builtin, "alter"));
  await mkdir(join(builtin, "lookup", "private"), { recursive: true });
  await writeFile(join(builtin, "alter", "SKILL.md"), content("alter", "Locked"));
  await writeFile(join(builtin, "lookup", "SKILL.md"), content("lookup", "Builtin", true));
  await writeFile(join(builtin, "lookup", "guide.md"), "Guide");
  await writeFile(join(builtin, "lookup", "secret.md"), "Secret");
  await writeFile(join(builtin, "lookup", "private", "notes.md"), "Notes");
  const web = await setup(undefined, false, undefined, () => Date.parse("2026-12-08T08:00:00Z"));
  expect((await web.read("/api/skills")).status).toBe(401);
  await web.login();
  const api = (method: string, path = "", value?: unknown) => fetch(web.base + "/api/skills" + path, { method,
    headers: { cookie: web.sessionCookie(), ...(value !== undefined && { "Content-Type": "application/json" }) },
    body: value === undefined ? undefined : JSON.stringify(value) });
  return { ...web, api };
}

async function error(res: Response, status: number, pattern?: RegExp) {
  expect(res.status).toBe(status);
  expect(await res.json()).toEqual({ error: pattern ? expect.stringMatching(pattern) : expect.any(String) });
}

it("updates the skill API, model prompt and node export when a native plugin is toggled", async () => {
  const prompts: string[] = [];
  const web = await setup(({ model, messages }, res) => {
    if (model === "offline/main") prompts.push(messages.filter(m => m.role === "system" || m.role === "developer")
      .map(m => m.content).join("\n"));
    say(res, "ok");
  }, false, undefined, Date.now, (app, dir) => installedPlugins(app, dir, { ALTER_BROWSER: "node" }));
  await web.login();
  const name = "browser-setup";
  const path = "/api/skills/" + name;
  const exported = join(web.dir, "node-skills", "current", name, "SKILL.md");
  const request = (method: string, path: string, body?: object) => fetch(web.base + path, { method,
    headers: { cookie: web.sessionCookie(), ...(body && { "Content-Type": "application/json" }) }, body: JSON.stringify(body) });
  const plugin = (enabled: boolean) => request("PATCH", "/api/plugins/browser", { enabled });
  const skills = async () => (await (await web.read("/api/skills")).json()).skills;
  const catalog = async () => (await (await web.read("/api/catalog")).json() as CatalogItem[]);
  const prompt = async () => {
    const count = prompts.length;
    const turn = await web.app.main.submit({ type: "input", content: "查看技能目录" }, context);
    expect((await turn.wait(context)).status).toBe("done");
    expect(prompts.length).toBeGreaterThan(count);
    return prompts.at(-1);
  };

  const plugins: PluginView[] = await (await web.read("/api/plugins")).json();
  expect(plugins).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "browser", provides: { channels: [], capabilities: ["browser"], sources: [], skills: [name] } }),
    expect.objectContaining({ id: "feishu", enabled: true, status: expect.objectContaining({ state: "needs-config" }) }),
  ]));
  expect(plugins.find(p => p.id === "feishu")?.provides.skills).toEqual(["feishu-setup"]);
  expect((await catalog()).find(p => p.id === "feishu")?.registers.skills).toBe(1);
  const bundled = { name, source: "builtin", pluginId: "browser", enabled: true, locked: false, overrides: false };
  expect(await skills()).toEqual(expect.arrayContaining([
    expect.objectContaining(bundled), expect.objectContaining({ name: "feishu-setup", source: "builtin", pluginId: "feishu" }),
  ]));
  expect(await (await web.read(path)).json()).toMatchObject({ ...bundled, content: expect.stringContaining("# 配置浏览器") });
  expect(await prompt()).toContain("browser-setup — 让 Alter 能用浏览器。");
  expect(await web.app.skills.read(name)).toContain("# 配置浏览器");
  expect(await readFile(exported, "utf8")).toContain("# 配置浏览器");
  await error(await request("PUT", path, { content: content(name, "User instructions") }), 409, /copy/i);
  await error(await request("DELETE", path), 409);

  const disabled = await plugin(false);
  expect(disabled.status).toBe(200);
  expect(await disabled.json()).toMatchObject({ enabled: false, provides: { skills: [name] } });
  expect((await catalog()).find(p => p.id === "browser")?.registers.skills).toBe(0);
  expect(await skills()).not.toContainEqual(expect.objectContaining({ name }));
  await error(await web.read(path), 404);
  expect(await prompt()).not.toContain(`${name} —`);
  expect(await web.app.skills.read(name)).toBeUndefined();
  await expect(readFile(exported)).rejects.toMatchObject({ code: "ENOENT" });

  expect((await plugin(true)).status).toBe(200);
  expect((await catalog()).find(p => p.id === "browser")?.registers.skills).toBe(1);
  expect(await prompt()).toContain("browser-setup — 让 Alter 能用浏览器。");
  const copied = await web.post(path + "/copy");
  expect(copied.status).toBe(200);
  expect(await copied.json()).toMatchObject({ name, source: "user", overrides: true });
  const updated = await request("PUT", path, { content: content(name, "User instructions") });
  expect(updated.status).toBe(200);
  const override = await updated.json();
  expect(override).toMatchObject({ name, source: "user", overrides: true });
  expect(override).not.toHaveProperty("pluginId");
  expect(await prompt()).toContain("browser-setup — Use browser-setup");
  expect(await web.app.skills.read(name)).toBe("User instructions\n");

  expect((await plugin(false)).status).toBe(200);
  expect(await skills()).toContainEqual({ ...override, overrides: false });
  expect(await prompt()).toContain("browser-setup — Use browser-setup");
  expect((await plugin(true)).status).toBe(200);
  expect((await request("DELETE", path)).status).toBe(204);
  expect(await (await web.read(path)).json()).toMatchObject(bundled);
});

it("lists, reads, copies, toggles, updates, versions, restores and deletes skills through the web API", async () => {
  const { api, base, dir, sessionCookie } = await fixture();
  const builtins = await (await api("GET")).json();
  expect(builtins).toEqual({ dir: "skills", skills: [
    { name: "alter", description: "Use alter", source: "builtin", overrides: false, enabled: true, locked: true, files: [],
      updatedAt: expect.any(Number), updatedBy: null },
    { name: "lookup", description: "Use lookup", source: "builtin", overrides: false, enabled: true, locked: false,
      files: ["guide.md"], updatedAt: expect.any(Number), updatedBy: null },
  ] });
  expect(await (await api("GET", "/lookup")).json()).toEqual({ ...builtins.skills[1], content: content("lookup", "Builtin", true) });
  expect(await (await api("GET", "/lookup/files/guide.md")).json()).toEqual({ path: "guide.md", content: "Guide" });
  await error(await api("GET", "/lookup/files/secret.md"), 404);
  await error(await api("GET", "/lookup/files/private/notes.md"), 404);
  await error(await api("PUT", "/lookup", { content: content("lookup", "Change") }), 409, /copy/i);
  await error(await api("DELETE", "/lookup"), 409);
  await error(await api("PUT", "/lookup/files/guide.md", { content: "Change" }), 409);
  await error(await api("DELETE", "/lookup/files/guide.md"), 409);
  await error(await api("PATCH", "/alter", { enabled: false }), 400, /locked/i);
  await error(await api("PATCH", "/alter", { enabled: true }), 400, /locked/i);
  await error(await api("PUT", "/alter", { content: content("alter", "Change") }), 400);
  await error(await api("POST", "/alter/copy"), 400);
  await error(await api("DELETE", "/alter"), 400);
  await error(await api("PUT", "/mine", { content: content("other", "Wrong name") }), 400, /name/);
  await error(await api("PUT", "/mine", { content: "No frontmatter" }), 400, /frontmatter/);
  await error(await api("PATCH", "/lookup", { enabled: "no" }), 400);
  await error(await api("GET", "/missing"), 404);
  await error(await api("GET", "/missing/history"), 404);
  await error(await api("POST", "/missing/copy"), 404);
  await error(await api("PATCH", "/missing", { enabled: true }), 404);
  await error(await api("GET", "/lookup/restore"), 405);
  await error(await api("POST", "/lookup/restore", { id: false }), 400);
  await error(await api("POST", "/lookup/restore", { id: "missing" }), 404);
  await error(await fetch(base + "/api/skills/lookup/copy", { method: "POST",
    headers: { cookie: sessionCookie(), Origin: "https://other.example" } }), 403);

  const copied = await (await api("POST", "/lookup/copy")).json();
  expect(copied).toEqual({ ...builtins.skills[1], source: "user", overrides: true, updatedBy: "user", updatedAt: expect.any(Number) });
  await error(await api("POST", "/lookup/copy"), 409);
  await expect(readFile(join(dir, "skills", "lookup", "secret.md"))).rejects.toMatchObject({ code: "ENOENT" });
  const disabled = await api("PATCH", "/lookup", { enabled: false });
  expect(await disabled.json()).toEqual({ ...copied, enabled: false });
  expect(await readFile(join(dir, "config/user.yaml"), "utf8")).toMatch(/skills:\n  disabled:\n    - lookup/);
  expect((await (await api("PATCH", "/lookup", { enabled: true })).json()).enabled).toBe(true);

  const mine = await (await api("PUT", "/mine", { content: content("mine", "Created") })).json();
  expect(mine).toEqual({ name: "mine", description: "Use mine", source: "user", overrides: false, enabled: true, locked: false,
    files: [], updatedAt: expect.any(Number), updatedBy: "user" });
  expect(await (await api("GET", "/mine/history")).json()).toEqual({ entries: [] });

  const path = "nested/run script.sh";
  const file = "/lookup/files/nested/run%20script.sh";
  expect(await (await api("PUT", file, { content: "echo hi" })).json()).toEqual({ path, content: "echo hi" });
  expect(await (await api("GET", file)).json()).toEqual({ path, content: "echo hi" });
  const first = (await (await api("GET", "/lookup/history")).json()).entries[0];
  expect(first).toEqual({ id: "2026-12-08T08:00:00.000Z-user", at: 1796716800000, by: "user" });
  expect(await (await api("GET", "/lookup/history/" + first.id)).json()).toEqual({ ...first, content: content("lookup", "Builtin", true) });
  await error(await api("GET", "/lookup/history/missing"), 404);
  await error(await api("DELETE", "/lookup/files/SKILL.md"), 400);
  await error(await api("PUT", "/lookup/files/SKILL.md", { content: content("mine", "Wrong name") }), 400);
  expect((await api("PUT", "/lookup/files/SKILL.md", { content: content("lookup", "File route") })).status).toBe(200);
  expect((await api("DELETE", file)).status).toBe(204);
  await error(await api("GET", file), 404);
  await error(await api("DELETE", file), 404);
  expect((await api("PUT", "/lookup", { content: content("lookup", "Edited") })).status).toBe(200);
  expect((await api("DELETE", "/lookup")).status).toBe(204);
  expect((await (await api("GET", "/lookup")).json()).source).toBe("builtin");
  const lookupVersions = (await (await api("GET", "/lookup/history")).json()).entries;
  expect(lookupVersions).toHaveLength(5);
  expect(await (await api("POST", "/lookup/restore", { id: first.id })).json()).toMatchObject({ source: "user", overrides: true, files: ["guide.md"] });
  expect(await (await api("GET", "/lookup")).json()).toMatchObject({ content: content("lookup", "Builtin", true) });
  expect((await api("POST", "/lookup/restore", { id: lookupVersions[2].id })).status).toBe(200);
  expect(await (await api("GET", file)).json()).toEqual({ path, content: "echo hi" });

  for (let i = 0; i < 23; i++) expect((await api("PUT", "/mine", { content: content("mine", "Version " + i) })).status).toBe(200);
  const { entries } = await (await api("GET", "/mine/history")).json();
  expect(entries).toHaveLength(20);
  expect(entries.map((x: { at: number }) => x.at)).toEqual(entries.map((x: { at: number }) => x.at).sort((a: number, b: number) => b - a));
  expect(await (await api("GET", "/mine/history/" + entries[0].id)).json()).toMatchObject({ content: content("mine", "Version 21") });
  expect((await api("POST", "/mine/restore", { id: entries[0].id })).status).toBe(200);
  expect(await (await api("GET", "/mine/history")).json()).toMatchObject({ entries: expect.arrayContaining([entries[0]]) });
  expect((await (await api("GET", "/mine/history")).json()).entries).toHaveLength(20);
});

it.each([false, true])("filters copied admin files and rejects unsafe attachment reads and writes (admin %s)", async admin => {
  const { api, base, dir, sessionCookie } = await fixture(admin);
  const copied = await (await api("POST", "/lookup/copy")).json();
  expect(copied.files).toEqual(admin ? ["guide.md", "private/notes.md", "secret.md"] : ["guide.md"]);
  expect((await api("GET", "/lookup/files/private/notes.md")).status).toBe(admin ? 200 : 404);
  const exported = readFile(join(dir, "node-skills", "current", "lookup", "private", "notes.md"), "utf8");
  if (admin) expect(await exported).toBe("Notes");
  else await expect(exported).rejects.toMatchObject({ code: "ENOENT" });
  const folder = join(dir, "skills", "lookup");
  const outside = join(dir, "outside.txt");
  await writeFile(outside, "keep");
  await symlink(outside, join(folder, "link.txt"));
  await symlink(dir, join(folder, "linked"), "dir");
  await writeFile(join(folder, "binary"), Buffer.from([0, 255]));
  await writeFile(join(folder, "large"), Buffer.alloc(256 * 1024 + 1, 97));
  await writeFile(join(folder, "limit"), Buffer.alloc(256 * 1024, 97));
  await error(await api("GET", "/lookup/files/binary"), 415);
  await error(await api("GET", "/lookup/files/large"), 415);
  expect((await (await api("GET", "/lookup/files/limit")).json()).content).toHaveLength(256 * 1024);
  await error(await api("GET", "/lookup/files/link.txt"), 404);
  await error(await api("GET", "/lookup/files/linked/outside.txt"), 404);
  await error(await api("PUT", "/lookup/files/link.txt", { content: "escape" }), 400);
  await error(await api("PUT", "/lookup/files/linked/outside.txt", { content: "escape" }), 400);
  await error(await api("DELETE", "/lookup/files/link.txt"), 404);
  await error(await api("GET", "/lookup/files/%2Foutside.txt"), 400);
  await error(await api("GET", "/lookup/files/a%5Coutside.txt"), 400);
  const raw = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
    const req = request(new URL(base), { path: "/api/skills/lookup/files/%2E%2E/outside.txt", headers: { cookie: sessionCookie() } }, res => {
      let body = "";
      res.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject).end();
  });
  expect(raw.status).toBe(400);
  expect(JSON.parse(raw.body)).toEqual({ error: expect.any(String) });
  expect(await readFile(outside, "utf8")).toBe("keep");
});
