import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { afterEach, expect, it, vi } from "vitest";
import { openSettings } from "../src/settings.ts";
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
    root: join(dir, "workspace"), open: () => openSettings(dir, defaults, vi.fn<() => Promise<FeedbackSettings>>(), join(dir, "workspace")) };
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

it("exports system values and never loads system.yaml as input", async () => {
  const f = await prepare();
  const settings = f.open();
  const recommendation = { baseHours: 8, minHours: 4, maxHours: 48, intervalHours: 8, adoptionRate: 0.5, demand: "需求 0.00" };
  settings.writeSystem(recommendation);
  const sample = await readFile(f.system, "utf8");
  expect(sample).toContain("# 由 Alter 自动维护，修改会被覆盖；要改请写 user.yaml");
  expect(parse(sample)).toEqual({ heartbeat: { ...defaults, ...recommendation }, approvalModel: "on", compactAtTokens: 400_000, workspaceRoot: f.root });
  await writeFile(f.system, "heartbeat: { enabled: false }\napprovalModel: 'off'\n");
  expect(settings.heartbeat.enabled).toBe(true);
  expect(f.open().approvalModel).toBe("on");
  settings.writeSystem(recommendation);
  expect(await readFile(f.system, "utf8")).toBe(sample);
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
