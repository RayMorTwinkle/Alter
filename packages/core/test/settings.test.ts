import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { afterEach, expect, it, vi } from "vitest";
import { openSettings } from "../src/settings.ts";
import type { NativePluginDescription } from "../src/plugin-settings.ts";
import type { FeedbackSettings } from "../src/feedback-settings.ts";

const defaults = { enabled: true, start: "08:00", end: "23:00" };
let dir: string;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (dir) await rm(dir, { recursive: true, force: true });
});
async function prepare() {
  dir = await mkdtemp(join(tmpdir(), "alter-settings-"));
  vi.stubEnv("ALTER_APPROVAL_MODEL", "on");
  return { user: join(dir, "config/user.yaml"), system: join(dir, "config/system.yaml"), legacy: join(dir, "settings.json"),
    root: join(dir, "workspace"), open: (plugins?: NativePluginDescription[]) =>
      openSettings(dir, defaults, vi.fn<() => Promise<FeedbackSettings>>(), join(dir, "workspace"), Date.now, plugins) };
}

it("migrates only non-default values, gives existing YAML precedence, and ignores the archived JSON", async () => {
  const f = await prepare();
  await mkdir(join(dir, "config"));
  await writeFile(f.user, "# 已有手写注释\nheartbeat:\n  end: '22:00'\n");
  await writeFile(f.legacy, JSON.stringify({ approvalModel: "off", compactAtTokens: 400_000,
    workspaceRoot: f.root, heartbeat: { enabled: true, start: "09:00", end: "21:00" } }));
  const settings = f.open();
  const content = await readFile(f.user, "utf8");
  expect(content).toContain("# 已有手写注释");
  expect(parse(content)).toEqual({ approvalModel: "off", heartbeat: { start: "09:00", end: "22:00" } });
  expect(settings.view()).toMatchObject({ compactAtTokens: 400_000, workspaceRoot: f.root,
    heartbeat: { enabled: true, start: "09:00", end: "22:00", intervalHours: null, frequency: null } });
  await expect(readFile(f.legacy, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  expect(JSON.parse(await readFile(f.legacy + ".migrated", "utf8")).approvalModel).toBe("off");
  await writeFile(f.legacy, "legacy file that should no longer be parsed");
  expect(f.open().approvalModel).toBe("off");
});

it("preserves comments across a patch and keeps the last valid values during manual edits", async () => {
  const f = await prepare();
  const settings = f.open();
  const template = await readFile(f.user, "utf8");
  expect(template).toContain("#   frequency: default");
  settings.patch({ compactAtTokens: 100 });
  expect(await readFile(f.user, "utf8")).toContain("#   frequency: default");
  await writeFile(f.user, "# 主配置\nheartbeat:\n  start: '09:00' # 保留此注释\n  frequency: less\n  intervalHours: 12\n");
  expect(settings.heartbeat).toEqual({ enabled: true, start: "09:00", end: "23:00", intervalHours: 12, frequency: "less" });
  settings.patch({ heartbeat: { frequency: null, intervalHours: null }, workspaceRoot: join(f.root, "new") });
  const edited = await readFile(f.user, "utf8");
  expect(edited).toContain("# 主配置");
  expect(edited).toContain("# 保留此注释");
  expect(parse(edited)).toMatchObject({ heartbeat: { start: "09:00" }, workspaceRoot: join(f.root, "new") });
  expect(parse(edited).heartbeat).not.toHaveProperty("frequency");
  expect(parse(edited).heartbeat).not.toHaveProperty("intervalHours");
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  await writeFile(f.user, "heartbeat: [\n");
  expect(settings.heartbeat.start).toBe("09:00");
  expect(settings.view().configError).toMatch(/config\/user.yaml.*Invalid YAML/);
  expect(warning).toHaveBeenCalledOnce();
  expect(() => settings.patch({ heartbeat: { enabled: false } })).toThrow(/Invalid YAML/);
  expect(await readFile(f.user, "utf8")).toBe("heartbeat: [\n");
  await writeFile(f.user, "heartbeat: { enabled: false }\n");
  expect(settings.view()).toMatchObject({ heartbeat: { enabled: false, start: "08:00" }, configError: null });
});

it("hot reloads blank leaves and comment-only parents as unset overrides", async () => {
  const f = await prepare();
  const settings = f.open();
  settings.patch({ approvalModel: "off", compactAtTokens: 12345, workspaceRoot: join(f.root, "custom"),
    heartbeat: { enabled: false, start: "09:00", end: "22:00", intervalHours: 12, frequency: "less" },
    skills: { disabled: ["lookup"] } });
  await writeFile(f.user, `approvalModel:
compactAtTokens:
workspaceRoot:
heartbeat:
  enabled:
  start:
  end: "21:00"
  intervalHours:
  frequency:
skills:
  disabled:
`);
  expect(settings.view()).toMatchObject({ approvalModel: "on", compactAtTokens: 400_000, workspaceRoot: f.root,
    heartbeat: { ...defaults, end: "21:00", intervalHours: null, frequency: null }, configError: null });
  expect(settings.disabledSkills).toEqual([]);
  await writeFile(f.user, "heartbeat:\n  # end: '21:00'\nskills: # disabled list\n");
  expect(settings.view()).toMatchObject({ heartbeat: { ...defaults, intervalHours: null, frequency: null }, configError: null });
  expect(settings.disabledSkills).toEqual([]);
  settings.patch({ heartbeat: { intervalHours: 6 }, skills: { disabled: ["lookup"] } });
  expect(settings.heartbeat.intervalHours).toBe(6);
  expect(settings.disabledSkills).toEqual(["lookup"]);
  const written = await readFile(f.user, "utf8");
  expect(written).toContain("# end: '21:00'");
  expect(written).toContain("# disabled list");
});

it("reloads blank plugin and node overrides and allows patches under blank plugin parents", async () => {
  const f = await prepare();
  const settings = f.open([{ id: "demo", name: "Demo", provides: { channels: [], capabilities: [], sources: [] }, settings: [
    { key: "DEMO_ADDRESS", label: "Address", type: "text", required: false, help: "Example address" },
  ] }]);
  await writeFile(f.user, `plugins:
  demo:
    enabled: true
    DEMO_ADDRESS:
  spare:
nodes:
  Office:
    browser:
  Studio:
    browser:
      backend:
      browser:
  Laptop:
  Desk:
    browser:
      backend: ego
      browser:
`);
  expect(settings.validateUserFile()).toBeNull();
  expect(settings.plugin("demo")).toEqual({ enabled: true });
  expect(settings.nodeOverrides).toEqual({ Desk: { browser: { backend: "ego" } } });
  for (const yaml of ["plugins:\nnodes:\n", "plugins:\n  demo: # comment\n"]) {
    await writeFile(f.user, yaml);
    expect(settings.validateUserFile()).toBeNull();
    expect(settings.plugin("demo")).toEqual({});
    expect(settings.nodeOverrides).toEqual({});
    settings.patchPlugin("demo", { DEMO_ADDRESS: "hello" });
    expect(settings.plugin("demo")).toEqual({ DEMO_ADDRESS: "hello" });
  }
});

it.each([
  ["heartbeat: { intervalHours: abc }", "Invalid heartbeat.intervalHours"],
  ["heartbeat: 5", "Invalid heartbeat keys"],
  ['heartbeat: { frequency: "" }', "Invalid heartbeat.frequency"],
  ["unexpected:", "Invalid settings keys"],
  ["heartbeat: { unexpected: }", "Invalid heartbeat keys"],
  ["skills: { unexpected: }", "Invalid skills.disabled"],
  ["skills: { disabled: [null] }", "Invalid skills.disabled"],
  ["skills: !!timestamp 2026-01-01", "Invalid skills.disabled"],
  ["plugins: { demo: { unexpected: } }", "Invalid plugin override"],
  ["nodes: { Office: { unexpected: } }", "Invalid nodes browser override"],
  ["nodes: { Office: { browser: { extensionToken: } } }", "Invalid nodes browser override"],
  ["nodes: { Office: { browser: { backend: existing, browser: } } }", "Invalid nodes browser override"],
])("validates %s after processing blanks", async (yaml, error) => {
  const f = await prepare();
  const settings = f.open();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await writeFile(f.user, yaml + "\n");
  expect(settings.validateUserFile()).toContain(error);
});

it("exports system values and never loads system.yaml as input", async () => {
  const f = await prepare();
  const settings = f.open();
  const recommendation = { baseHours: 8, minHours: 4, maxHours: 48, intervalHours: 8, adoptionRate: 0.5, demand: "需求 0.00" };
  settings.writeSystem(recommendation);
  const sample = await readFile(f.system, "utf8");
  expect(sample).toContain("# 由 Alter 自动维护，修改会被覆盖；要改请写 user.yaml");
  expect(parse(sample)).toEqual({ heartbeat: { ...defaults, ...recommendation }, approvalModel: "on", compactAtTokens: 400_000, workspaceRoot: f.root });
  await writeFile(f.system, "heartbeat: { enabled: false }\napprovalModel: 'off'\n");
  await writeFile(f.user, "approvalModel:\nheartbeat:\n  intervalHours:\n");
  expect(settings.view().configError).toBeNull();
  expect(settings.heartbeat.enabled).toBe(true);
  expect(f.open().approvalModel).toBe("on");
  settings.writeSystem(recommendation);
  expect(await readFile(f.system, "utf8")).toBe(sample);
});

it("requires the approval digest and reports an unchanged approved write without a snapshot", async () => {
  const f = await prepare();
  const settings = f.open();
  const original = await readFile(f.user, "utf8");
  const edit = { content: "heartbeat: { intervalHours: 12 }\n" };
  expect(() => settings.applyShell(edit)).toThrow("Missing approval digest");
  expect(() => settings.applyShell(edit, "wrong-digest")).toThrow("changed since the approval preview");
  expect(await readFile(f.user, "utf8")).toBe(original);

  const applied = settings.applyShell(edit, settings.configProposal(edit).digest);
  expect(applied).toEqual({ status: "applied", historyId: settings.history()[0]!.id, changed: ["heartbeat.intervalHours"] });
  expect(await readFile(join(dir, settings.history()[0]!.path), "utf8")).toBe(original);
  expect(settings.applyShell(edit, settings.configProposal(edit).digest)).toEqual({ status: "unchanged", historyId: null, changed: [] });
  expect(settings.history()).toHaveLength(1);
});

it("reports cleared keys in the approved write receipt", async () => {
  const f = await prepare();
  const settings = f.open();
  settings.patch({ compactAtTokens: 400_000, heartbeat: { intervalHours: 12 } });
  const edit = { content: "compactAtTokens:\nheartbeat:\n  intervalHours:\n" };
  expect(settings.applyShell(edit, settings.configProposal(edit).digest)).toMatchObject({
    status: "applied", changed: ["compactAtTokens", "heartbeat.intervalHours"],
  });
  expect(settings.view()).toMatchObject({ compactAtTokens: 400_000, heartbeat: { intervalHours: null }, configError: null });
});

it("validates and hot reloads disabled skills while preserving YAML comments", async () => {
  const f = await prepare();
  const settings = f.open();
  expect(await readFile(f.user, "utf8")).toContain("# skills: { disabled: [] }");
  await writeFile(f.user, "# saved comment\nskills:\n  disabled: [lookup] # disabled comment\n");
  expect(settings.disabledSkills).toEqual(["lookup"]);
  settings.patch({ skills: { disabled: ["lookup", "report"] } });
  expect(await readFile(f.user, "utf8")).toContain("# saved comment");
  expect(await readFile(f.user, "utf8")).toContain("# disabled comment");
  for (const disabled of [["alter"], ["../lookup"], ["lookup", 1], "lookup"]) {
    expect(() => settings.patch({ skills: { disabled } })).toThrow(/Invalid skills.disabled/);
  }
  await writeFile(f.user, "skills: { disabled: [alter] }\n");
  expect(settings.disabledSkills).toEqual(["lookup", "report"]);
  expect(settings.validateUserFile()).toContain("Invalid skills.disabled");
});

it("retains 50 exact versions, recovers the previous valid settings across restart, and records restores", async () => {
  const f = await prepare();
  const settings = f.open();
  const original = "# 保留注释\ncompactAtTokens: 12345\n";
  await writeFile(f.user, original);
  expect(settings.compactAtTokens).toBe(12345);
  settings.patch({ compactAtTokens: 23000 });
  const version = settings.history()[0]!;
  expect(version).toMatchObject({ source: "api", diff: expect.stringContaining("-compactAtTokens: 12345") });
  await writeFile(f.user, "heartbeat: [\n");
  const reopened = f.open();
  expect(reopened.compactAtTokens).toBe(23000);
  expect(reopened.validateUserFile()).toMatch(/Invalid YAML/);
  reopened.restore(version.id);
  expect(await readFile(f.user, "utf8")).toBe(original);
  expect(reopened.history()[0]).toMatchObject({ source: "restore", diff: expect.stringContaining("+compactAtTokens: 12345") });
  for (let edit = 1; edit <= 50; edit++) reopened.patch({ compactAtTokens: edit });
  expect(reopened.history()).toHaveLength(50);
  expect(() => reopened.restore(version.id)).toThrow(/Settings version not found/);
  expect(() => reopened.restore("../user")).toThrow(/Settings version not found/);
  await writeFile(f.user, "compactAtTokens: 1000\n");
  expect(f.open().history()[0]).toMatchObject({ source: "manual", diff: expect.stringContaining("+compactAtTokens: 1000") });
});


it("archives an offline edit against the last valid YAML containing plugin fields", async () => {
  const f = await prepare();
  const definitions: NativePluginDescription[] = [{ id: "demo", name: "Demo",
    provides: { channels: [], capabilities: [], sources: [] }, settings: [
      { key: "DEMO_ADDRESS", label: "Address", type: "text", required: false, help: "Example address" },
      { key: "DEMO_TOKEN", label: "Token", type: "text", required: false, help: "Misclassified fixture credential" },
    ] }];
  const original = "plugins: { demo: { DEMO_ADDRESS: hello } }\n";
  await mkdir(join(dir, "config"));
  await writeFile(f.user, original);
  expect(f.open(definitions).plugin("demo")).toEqual({ DEMO_ADDRESS: "hello" });
  await writeFile(f.user, "compactAtTokens: 1000\n");
  const reopened = f.open(definitions);
  const entry = reopened.history()[0]!;
  expect(entry).toMatchObject({ source: "manual", diff: expect.stringContaining("-plugins:") });
  expect(await readFile(join(dir, entry.path), "utf8")).toBe(original);
  await writeFile(f.user, "plugins: { demo: { DEMO_TOKEN: rejected } }\n");
  expect(reopened.validateUserFile()).toMatch(/non-secret/);
  expect(reopened.history()).toEqual([entry]);
});
