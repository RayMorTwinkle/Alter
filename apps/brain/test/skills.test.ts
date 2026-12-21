import { request } from "node:http";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { context, type CatalogItem, type PluginView } from "@alter/core";
import { afterEach, expect, it, vi } from "vitest";
import { say } from "../../../packages/core/test/fixtures/gateway.ts";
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
  const bundled = { name, source: "plugin", pluginId: "browser", enabled: true, locked: false, readonly: true };
  expect(await skills()).toEqual(expect.arrayContaining([
    expect.objectContaining(bundled), expect.objectContaining({ name: "feishu-setup", source: "plugin", pluginId: "feishu", readonly: true }),
  ]));
  expect(await (await web.read(path)).json()).toMatchObject({ ...bundled, content: expect.stringContaining("# 配置浏览器") });
  expect(await prompt()).toContain("browser-setup — 让 Alter 能用浏览器。");
  expect(await web.app.skills.read(name)).toContain("# 配置浏览器");
  expect(await readFile(exported, "utf8")).toContain("# 配置浏览器");
  await error(await request("PUT", path, { content: content(name, "User instructions") }), 409, /只读技能/);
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
  expect(await copied.json()).toMatchObject({ name: "browser-setup-mine", source: "mine", readonly: false });
  const minePath = "/api/skills/browser-setup-mine";
  const updated = await request("PUT", minePath, { content: content("browser-setup-mine", "User instructions") });
  expect(updated.status).toBe(200);
  expect(await updated.json()).toMatchObject({ name: "browser-setup-mine", source: "mine", readonly: false });
  expect(await prompt()).toContain("browser-setup-mine — Use browser-setup-mine");
  expect(await web.app.skills.read("browser-setup-mine")).toBe("User instructions\n");
  expect((await plugin(false)).status).toBe(200);
  expect(await skills()).toContainEqual(expect.objectContaining({ name: "browser-setup-mine", source: "mine" }));
  expect(await prompt()).toContain("browser-setup-mine — Use browser-setup-mine");
  expect((await plugin(true)).status).toBe(200);
  expect((await request("DELETE", minePath)).status).toBe(204);
  expect(await (await web.read(path)).json()).toMatchObject(bundled);

});

it("lists read-only and writable skills through the web API", async () => {
  const { api, dir } = await fixture();
  const listed = await (await api("GET")).json();
  expect(listed.skills).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "alter", source: "builtin", readonly: true }),
    expect.objectContaining({ name: "lookup", source: "builtin", readonly: true }),
  ]));
  await error(await api("PUT", "/lookup", { content: content("lookup", "Change") }), 409, /只读技能/);
  await error(await api("DELETE", "/lookup"), 409, /只读技能/);
  const copied = await (await api("POST", "/lookup/copy")).json();
  expect(copied).toMatchObject({ name: "lookup-mine", source: "mine", readonly: false });
  const mine = await (await api("PUT", "/lookup-mine", { content: content("lookup-mine", "Created") })).json();
  expect(mine).toMatchObject({ name: "lookup-mine", source: "mine", readonly: false });
  expect(await readFile(join(dir, "skills", "lookup-mine", "SKILL.md"), "utf8")).toContain("Created");
  await error(await api("PATCH", "/lookup", { enabled: false }), 409, /只读技能/);
  expect((await (await api("GET", "/lookup")).json()).source).toBe("builtin");
});


it("copies skill attachments and rejects unsafe attachment reads and writes", async () => {
  const { api, base, dir, sessionCookie } = await fixture();
  const copied = await (await api("POST", "/lookup/copy")).json();
  expect(copied.files).toEqual(["guide.md", "private/notes.md", "secret.md"]);
  expect((await api("GET", "/lookup-mine/files/private/notes.md")).status).toBe(200);
  expect(await readFile(join(dir, "node-skills", "current", "lookup", "private", "notes.md"), "utf8")).toBe("Notes");
  const folder = join(dir, "skills", "lookup-mine");
  const outside = join(dir, "outside.txt");
  await writeFile(outside, "keep");
  await symlink(outside, join(folder, "link.txt"));
  await symlink(dir, join(folder, "linked"), "dir");
  await writeFile(join(folder, "binary"), Buffer.from([0, 255]));
  await writeFile(join(folder, "large"), Buffer.alloc(256 * 1024 + 1, 97));
  await writeFile(join(folder, "limit"), Buffer.alloc(256 * 1024, 97));
  await error(await api("GET", "/lookup-mine/files/binary"), 415);
  await error(await api("GET", "/lookup-mine/files/large"), 415);
  expect((await (await api("GET", "/lookup-mine/files/limit")).json()).content).toHaveLength(256 * 1024);
  await error(await api("GET", "/lookup-mine/files/link.txt"), 404);
  await error(await api("GET", "/lookup-mine/files/linked/outside.txt"), 404);
  await error(await api("PUT", "/lookup-mine/files/link.txt", { content: "escape" }), 400);
  await error(await api("PUT", "/lookup-mine/files/linked/outside.txt", { content: "escape" }), 400);
  await error(await api("DELETE", "/lookup-mine/files/link.txt"), 404);
  await error(await api("GET", "/lookup-mine/files/%2Foutside.txt"), 400);
  await error(await api("GET", "/lookup-mine/files/a%5Coutside.txt"), 400);
  const raw = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
    const req = request(new URL(base), { path: "/api/skills/lookup-mine/files/%2E%2E/outside.txt", headers: { cookie: sessionCookie() } }, res => {
      let body = "";
      res.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject).end();
  });
  expect(raw.status).toBe(400);
  expect(JSON.parse(raw.body)).toEqual({ error: expect.any(String) });
  expect(await readFile(outside, "utf8")).toBe("keep");
});
