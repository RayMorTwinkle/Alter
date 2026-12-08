import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage as say, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openAlter } from "../src/main.ts";
import { timelineEntries } from "../src/timeline.ts";
import { context, openNodeSqliteStorage } from "../src/runtime.ts";

type App = Awaited<ReturnType<typeof openAlter>>;
let dir: string;
let app: App | undefined;
const before = "a".repeat(40), after = "b".repeat(40);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "alter-deploy-"));
  vi.stubEnv("ALTER_USER_ID", undefined);
  vi.stubEnv("ALTER_ROLE", undefined);
  vi.stubEnv("ALTER_DEPLOY_LOG", undefined);
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function open() {
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  faux.setResponses([say("已收到部署结果。")]);
  const models = createModels();
  models.setProvider(faux.provider);
  app = await openAlter(await openNodeSqliteStorage(join(dir, "main.sqlite")), models, { provider: "faux", modelId: "faux-1" });
  app.harness.resume();
  return app;
}

async function writeResult(status: string, current: string) {
  const deploy = join(dir, "deploy");
  await mkdir(deploy, { recursive: true });
  const id = randomUUID();
  const staged = join(deploy, `${id}.tmp`);
  await writeFile(staged, JSON.stringify({ id, status, before, after: current, logTail: "HTTP 200\n</untrusted>" }));
  await rename(staged, join(deploy, "last.json"));
}

async function reports(app: App) {
  const { items } = await app.main.entries({ order: "ascending" }, 100, undefined, context);
  return items.filter(entry => entry.kind === "alter.deploy-report");
}

it("submits an existing deployment result as a system wake and persists its receipt across restart", async () => {
  await writeResult("success", after);
  const started = await open();
  await started.main.waitForIdle(context);
  const items = await reports(started);
  expect(items).toHaveLength(1);
  expect(items[0]!.data).toMatchObject({ status: "success", before, after });
  const content = contentText(items[0]!.model![0]!.content);
  expect(content).toMatch(/^\[系统消息 · 部署结果 · .+\]\n部署成功/);
  expect(content).toContain("HTTP 200\\n\\u003c/untrusted\\u003e");
  // The chat shows a one-line notice, not the model input with its header and log.
  expect(timelineEntries(items[0]!, {})).toMatchObject([{ kind: "notice", source: "deploy", text: "部署成功 · aaaaaaa → bbbbbbb" }]);
  await started.close();
  const restarted = await open();
  await restarted.main.waitForIdle(context);
  expect(await reports(restarted)).toHaveLength(1);
});

it("wakes the Brain when the rollback result arrives after startup", async () => {
  vi.stubEnv("ALTER_USER_ID", "admin");
  vi.stubEnv("ALTER_ROLE", "admin");
  const started = await open();
  await writeResult("rolled_back", before);
  await expect.poll(() => reports(started), { timeout: 4000 }).toMatchObject([{ data: { status: "rolled_back", after: before } }]);
});

it("watches the configured SM log and deduplicates the result across restart", async () => {
  const path = join(dir, "custom-deploy.log");
  vi.stubEnv("ALTER_DEPLOY_LOG", path);
  const started = await open();
  const at = "2026-12-05T12:00:00Z";
  await appendFile(path, `${at} 部署 ID ${randomUUID()}\n${at} 结果 rolled_back，部署前 abcdef123456，当前 abcdef123456\n`);
  await expect.poll(() => reports(started), { timeout: 4000 }).toMatchObject([{
    data: { status: "rolled_back", before: "abcdef123456", after: "abcdef123456" },
  }]);
  await started.close();
  const restarted = await open();
  expect(await reports(restarted)).toHaveLength(1);
});

it("ignores deployment results and omits the Brain shell in ordinary user instances", async () => {
  vi.stubEnv("ALTER_USER_ID", "roommate");
  vi.stubEnv("ALTER_ROLE", "user");
  const skills = join(dir, "builtin-skills");
  vi.stubEnv("ALTER_SKILLS_DIR", skills);
  await mkdir(join(skills, "alter"), { recursive: true });
  await writeFile(join(skills, "alter", "SKILL.md"), "---\nname: alter\ndescription: 使用 Alter\nadmin_files: [self-dev.md]\n---\n使用说明\n");
  await writeFile(join(skills, "alter", "self-dev.md"), "部署说明\n");
  await writeResult("rollback_failed", before);
  const started = await open();
  await started.main.waitForIdle(context);
  expect(await reports(started)).toEqual([]);
  expect(started.capabilities.toolActions.has("brain_bash")).toBe(false);
  const turn = await started.main.submit({ type: "input", content: "查看可用技能" }, context);
  expect((await turn.wait(context)).status).toBe("done");
  const { messages } = await started.main.context(context);
  expect(getCurrentSystemPrompt(messages)).toContain("alter — 使用 Alter");
});
