import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage as say, fauxProvider, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it, vi } from "vitest";
import { answerUserPermission, Requests } from "../src/broker.ts";
import { openAlter } from "../src/main.ts";
import { LeaseHistory } from "../src/leases.ts";
import { AllowedCapabilities } from "../src/settings.ts";
import { context, defineTool, MemoryStorage, reply } from "../src/runtime.ts";
import { submitMessage } from "../src/timeline.ts";

const call = (tool: string, args: Parameters<typeof fauxToolCall>[1]) => say(fauxToolCall(tool, args), { stopReason: "toolUse" });
const configReceipt = (text: string) => JSON.parse(text.replace(/^<harness>\n\[error\] Tool call blocked: (.*)\n<\/harness>$/, "$1"));
afterEach(() => vi.unstubAllEnvs());

it("resolves unambiguous action and tool names to the leased capability ID", async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "alter-brain-leases-"));
  vi.stubEnv("ALTER_ROLE", "admin");
  vi.stubEnv("ALTER_SKILLS_DIR", join(dir, "skills"));
  const provider = fauxProvider({ tokensPerSecond: Infinity });
  const models = createModels();
  models.setProvider(provider.provider);
  const names = ["bash", "brain_bash", "notes_read", "list", "missing"];
  const results: { text: string; error: boolean }[] = [];
  const offered: string[][] = [];
  const lease = (capability: string) => call("enable_tool", { capability });
  provider.setResponses([lease(names[0]!), ...names.map<FauxResponseStep>((_, index) => ({ messages }) => {
    const last = messages.findLast(message => message.role === "toolResult")!;
    results.push({ text: contentText(last.content), error: last.isError });
    const tools = new Set<string>();
    for (const message of messages) {
      if (message.role !== "system") continue;
      for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
      for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
    }
    offered.push([...tools]);
    return names[index + 1] ? lease(names[index + 1]!) : say("完成");
  })]);
  const app = await openAlter(new MemoryStorage(), models, { provider: "faux", modelId: "faux-1" }, undefined, {}, { dataDir: dir, plugins: [{
    capability: { id: "fixture", actions: [{ name: "list", effect: "read" }] },
    tools: [defineTool({ name: "fixture_list", description: "Fixture", parameters: obj({}), async execute() { return reply("Fixture"); } })],
  }] });
  try {
    await submitMessage(app.main, "租用工具");
    await app.main.waitForIdle(context);
    expect(results.slice(0, 3)).toEqual(["brain", "brain", "notes"].map(id => ({ text: "Enabled " + id, error: false })));
    expect(offered[0]).toContain("brain_bash");
    expect(offered[2]).toContain("notes_read");
    expect(results.slice(3)).toEqual(Array(2).fill({ text: "Capability is not leasable. 可租用：brain, calendar, fixture, notes, outbox", error: true }));
    const history = await app.harness.snapshot(LeaseHistory, app.main.id, context);
    expect(Object.values(history!.byId).map(record => record.capability)).toEqual(["brain", "brain", "notes"]);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("requires one-time approval with the exact YAML diff and protects the live settings from indirect shell writes", async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "alter-brain-shell-"));
  const skillsDir = join(dir, "skills");
  vi.stubEnv("ALTER_ROLE", "admin");
  vi.stubEnv("ALTER_SKILLS_DIR", skillsDir);
  vi.stubEnv("ALTER_TEST_PRIVATE", "fixture-private-value");
  vi.stubEnv("ALTER_APPROVAL_MODEL", "on");
  const commands: ({ command: string } & Parameters<typeof fauxToolCall>[1])[] = [
    { command: "pwd" },
    { command: "cat > config/user.yaml <<'YAML'\nheartbeat:\n  intervalHours: 12\nYAML" },
    { command: "printf '%s\\n' 'heartbeat: [' > config/user.yaml" },
    { command: "printf '%s\\n' \"$PWD\" \"$HOME\" \"$ALTER_SKILLS_DIR\" \"${ALTER_TEST_PRIVATE-unset}\"; /usr/bin/yes X", timeoutSec: 0.25 },
    { command: "destination=config/user; printf 'compactAtTokens: 123\\n' > \"$destination.yaml\"" },
    { command: "cat > config/user.yaml <<'YAML'\nheartbeat:\n  intervalHours: 24\nYAML" },
    { command: "restore placeholder" },
    { command: "cat > config/user.yaml <<'YAML'\nheartbeat: {}\nYAML" },
    { command: "cat config/user.yaml && ls config/.history | tail -3" },
    { command: "ls config/.history | tail -3" },
    { command: "grep -n 'a|b; c&&d' config/user.yaml | wc -l; pwd" },
    ...[
      "cat config/user.yaml > config/.history/copy.yaml",
      "cat config/user.yaml >> config/.history/copy.yaml",
      "cat config/user.yaml | tee config/.history/copy.yaml",
      "sed -i.bak 's/50000/20/' config/user.yaml",
      "mv config/user.yaml config/.history/copy.yaml",
      "cp config/user.yaml config/.history/copy.yaml",
      "rm config/user.yaml",
      "cat config/user.yaml | find config/.history -delete",
      "cat config/user.yaml || rm config/user.yaml",
    ].map(command => ({ command })),
    { command: "diff -u config/user.yaml config/user.yaml" },
    { command: "ls config/.history/symlink | tail -3" },
  ];
  const outputs: { text: string; error: boolean }[] = [];
  const reviews: { statement: { target: string }[] }[] = [];
  const provider = fauxProvider({ tokensPerSecond: Infinity });
  const models = createModels();
  models.setProvider(provider.provider);
  const steps: FauxResponseStep[] = [call("enable_tool", { capability: "brain" }), call("brain_bash", commands[0]!),
    ...commands.map<FauxResponseStep>((_, i) => ({ messages }) => {
      const last = messages.findLast(m => m.role === "toolResult")!;
      outputs.push({ text: contentText(last.content), error: last.isError });
      return commands[i + 1] ? call("brain_bash", commands[i + 1]!) : say("完成");
    })];
  provider.setResponses(Array.from({ length: steps.length + 2 }, () => (ctx, options, state, model) => {
    if (options?.metadata?.alterConversation === "judge") {
      reviews.push(JSON.parse(contentText(ctx.messages.at(-1)!.content)));
      return say('{"inScope":true,"reason":"只写用户配置"}');
    }
    const next = steps.shift();
    if (!next) throw new Error("Unexpected assistant call");
    return typeof next === "function" ? next(ctx, options, state, model) : next;
  }));
  const app = await openAlter(new MemoryStorage(), models, { provider: "faux", modelId: "faux-1" }, undefined, {}, { dataDir: dir });
  try {
    expect(app.capabilities.toolActions.get("brain_bash")).toMatchObject({ capability: "brain", effect: "write" });
    await app.main.commit(async tx => { (await tx.doc(AllowedCapabilities, app.main.id)).capabilities.push("brain"); }, context);
    app.settings.patch({ compactAtTokens: 50_000 });
    const version = app.settings.history()[0]!;
    commands[6] = { command: "cp " + version.path + " config/user.yaml" };
    const pending = async (command: string) => Object.values((await app.harness.snapshot(Requests, app.main.id, context))?.pending ?? {})
      .find(r => !r.checking && r.tool === "brain_bash" && JSON.parse(r.argumentsJson).command === command);
    async function card(index: number) {
      const command = commands[index]!.command;
      await expect.poll(() => pending(command), { timeout: 4000 }).toBeDefined();
      return (await pending(command))!;
    }
    await submitMessage(app.main, "检查并修改配置");
    const edit = await card(1);
    expect(edit).toMatchObject({ onceOnly: true, preview: { kind: "settings", path: "config/user.yaml",
      diff: expect.stringContaining("+  intervalHours: 12") } });
    expect(app.settings.heartbeat.intervalHours).toBeNull();
    await answerUserPermission(app.main, { requestId: edit.id, decision: "always" });
    const broad = await card(3);
    expect(JSON.parse(outputs[0]!.text)).toMatchObject({ exitCode: 0, stdout: dir + "\n", timedOut: false });
    expect(JSON.parse(outputs[1]!.text)).toMatchObject({ exitCode: 0, config: {
      status: "applied", path: "config/user.yaml", approvedBy: "user", historyId: app.settings.history()[0]!.id,
      changed: ["compactAtTokens", "heartbeat.intervalHours"],
    }, stdout: expect.stringContaining("已热加载") });
    expect(configReceipt(outputs[2]!.text)).toMatchObject({ config: {
      status: "invalid", reason: expect.stringContaining("Invalid YAML"), nextStep: expect.any(String),
    } });
    expect(outputs[2]!.error).toBe(true);
    expect(app.settings.heartbeat.intervalHours).toBe(12);
    expect(app.settings.history()[0]).toMatchObject({ source: "bash", diff: expect.stringContaining("+  intervalHours: 12") });
    await answerUserPermission(app.main, { requestId: broad.id, decision: "once" });
    const indirect = await card(4);
    const result = JSON.parse(outputs[3]!.text);
    expect(result).toMatchObject({ timedOut: true, truncated: true, exitCode: null });
    expect(result.stdout.startsWith(`${dir}\n${dir}\n${skillsDir}\nunset\n`)).toBe(true);
    expect(result.stdout).not.toContain("fixture-private-value");
    expect(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(16_384);
    await answerUserPermission(app.main, { requestId: indirect.id, decision: "once" });
    const stale = await card(5);
    expect(JSON.parse(outputs[4]!.text)).toMatchObject({ config: { status: "reverted", nextStep: expect.any(String) } });
    expect(outputs[4]!.error).toBe(true);
    expect(app.settings.heartbeat.intervalHours).toBe(12);
    await writeFile(join(dir, "config/user.yaml"), "compactAtTokens: 110000\n");
    await answerUserPermission(app.main, { requestId: stale.id, decision: "once" });
    const restore = await card(6);
    expect(JSON.parse(outputs[5]!.text)).toMatchObject({ config: {
      status: "conflict", reason: expect.stringContaining("changed since the approval preview"), nextStep: expect.any(String),
    } });
    expect(outputs[5]!.error).toBe(true);
    expect(restore.preview?.diff).toContain("-compactAtTokens: 110000");
    await answerUserPermission(app.main, { requestId: restore.id, decision: "once" });
    const denied = await card(7);
    await symlink(dir, join(dir, "config/.history/symlink"));
    await answerUserPermission(app.main, { requestId: denied.id, decision: "deny", note: "维持现有巡检间隔" });
    await app.main.waitForIdle(context);
    expect(await readFile(join(dir, "config/user.yaml"), "utf8")).toBe(await readFile(join(dir, version.path), "utf8"));
    expect(app.settings.history().map(row => row.source)).toEqual(["bash", "manual", "bash", "api"]);
    expect(JSON.parse(outputs[6]!.text)).toMatchObject({ config: {
      status: "applied", approvedBy: "user", historyId: app.settings.history()[0]!.id, changed: ["compactAtTokens"],
    } });
    expect(configReceipt(outputs[7]!.text)).toMatchObject({ config: {
      status: "denied", note: "维持现有巡检间隔", reason: "用户拒绝了这次配置修改，文件未改动", nextStep: "不要换方式重试",
    }, stdout: expect.stringContaining("用户拒绝了这次配置修改，文件未改动，不要换方式重试") });
    expect(outputs[7]!.error).toBe(true);
    expect(JSON.parse(outputs[8]!.text)).toMatchObject({ exitCode: 0, stdout: expect.stringContaining(app.settings.history()[0]!.id) });
    expect(JSON.parse(outputs[9]!.text)).toMatchObject({ exitCode: 0, stdout: expect.stringContaining(app.settings.history()[0]!.id) });
    const chain = JSON.parse(outputs[10]!.text);
    expect(chain.exitCode).toBe(0);
    expect(chain.stdout.trim().split("\n")).toEqual(["0", dir]);
    expect(outputs.slice(11, -2)).toHaveLength(9);
    for (const output of outputs.slice(11, -2)) {
      expect(output).toMatchObject({ error: true, text: expect.stringContaining("读取可以用管道") });
      expect(output!.text).toContain('"status":"invalid"');
    }
    expect(JSON.parse(outputs.at(-2)!.text)).toMatchObject({ exitCode: 0, stdout: "命令已完成。" });
    expect(outputs.at(-1)).toMatchObject({ error: true, text: expect.stringContaining("只读路径不可用") });
    expect(reviews).toHaveLength(0);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("reviews skill edits, captures the pre-command versions, and reports validation errors", async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "alter-brain-skill-edits-"));
  const builtins = join(dir, "builtin");
  vi.stubEnv("ALTER_SKILLS_DIR", builtins);
  vi.stubEnv("ALTER_ROLE", "admin");
  vi.stubEnv("ALTER_APPROVAL_MODEL", "on");
  const original = "---\nname: demo\ndescription: Demo\n---\nOriginal\n";
  const edited = original.replace("Original", "Edited");
  const invalid = "missing frontmatter\n";
  const heredoc = (content: string) => "cat > skills/demo/SKILL.md <<'SKILL'\n" + content + "SKILL";
  const commands = [
    "mkdir -p skills/demo",
    heredoc(original),
    "find skills/demo -maxdepth 1 -name '*.md'",
    "grep -n 'Original' skills/demo/SKILL.md",
    "head -n 1 skills/demo/SKILL.md",
    "wc -c skills/demo/SKILL.md",
    "stat skills/demo/SKILL.md",
    "cat skills/demo/SKILL.md | wc -c",
    heredoc(edited),
    heredoc(invalid),
    "rm -r skills/demo",
    "rm -r skills/.history/demo",
    "mkdir -p skills/alter",
    "rm -r skills",
  ];
  const provider = fauxProvider({ tokensPerSecond: Infinity });
  const models = createModels();
  models.setProvider(provider.provider);
  const outputs: { text: string; error: boolean }[] = [], reviews: string[] = [];
  const bash = (command: string) => call("brain_bash", { command });
  const steps: FauxResponseStep[] = [call("enable_tool", { capability: "brain" }), bash(commands[0]!),
    ...commands.map<FauxResponseStep>((_, i) => ({ messages }) => {
      const last = messages.findLast(m => m.role === "toolResult")!;
      outputs.push({ text: contentText(last.content), error: last.isError });
      return commands[i + 1] ? bash(commands[i + 1]!) : say("完成");
    })];
  provider.setResponses(Array.from({ length: 30 }, () => (ctx, options, state, model) => {
    if (options?.metadata?.alterConversation === "judge") {
      reviews.push(JSON.parse(contentText(ctx.messages.at(-1)!.content)).statement[0].target);
      return say('{"inScope":true,"reason":"只维护技能"}');
    }
    const next = steps.shift();
    if (!next) throw new Error("Unexpected assistant call");
    return typeof next === "function" ? next(ctx, options, state, model) : next;
  }));
  const app = await openAlter(new MemoryStorage(), models, { provider: "faux", modelId: "faux-1" }, undefined, {}, { dataDir: dir });
  try {
    const action = app.capabilities.toolActions.get("brain_bash")!;
    for (const command of ["ls -la skills", "cat skills/demo/SKILL.md", "tail -n 1 skills/demo/SKILL.md", "diff -u a b", "ls; pwd", "cat a | grep -i -A3 heartbeat", "grep -n -C 2 x a"]) {
      expect(action.effectFor?.({ command })).toBe("read");
    }
    for (const command of ["cat ../outside", "cat /outside", "find skills -delete", "cat $(pwd)", "ls > file", "grep -f x y", "grep -R x skills", "grep -A x a"]) {
      expect(action.effectFor?.({ command })).toBe("write");
      expect(action.reviewScope?.({ command })).toBeUndefined();
    }
    expect(action.reviewScope?.({ command: "rm skills/demo/guide.md" })?.target).toBe("skills/demo/guide.md");
    await submitMessage(app.main, "维护技能");
    const pending = async () => Object.values((await app.harness.snapshot(Requests, app.main.id, context))?.pending ?? {})
      .find(r => !r.checking && r.tool === "brain_bash");
    await expect.poll(async () => {
      const req = await pending();
      return req && JSON.parse(req.argumentsJson).command;
    }, { timeout: 6000 }).toBe(commands.at(-1));
    await answerUserPermission(app.main, { requestId: (await pending())!.id, decision: "once" });
    await app.main.waitForIdle(context);
    expect(reviews).toEqual(["skills/demo", "skills/demo/SKILL.md", "skills/demo/SKILL.md", "skills/demo/SKILL.md", "skills/demo"]);
    const parsed = outputs.slice(0, 11).map(o => JSON.parse(o.text));
    expect(parsed[0]).toMatchObject({ changedSkills: ["demo"], skillErrors: { demo: "Missing regular SKILL.md" } });
    expect(parsed[1]).toMatchObject({ changedSkills: ["demo"], skillErrors: {}, stdout: expect.stringContaining("已更新技能：demo") });
    expect(parsed[2]).toMatchObject({ exitCode: 0, stdout: "skills/demo/SKILL.md\n", changedSkills: [] });
    expect(parsed[3]).toMatchObject({ exitCode: 0, stdout: "5:Original\n" });
    expect(parsed.slice(4, 8).every(row => row.exitCode === 0 && !row.changedSkills.length)).toBe(true);
    expect(parsed[8]).toMatchObject({ changedSkills: ["demo"], skillErrors: {} });
    expect(parsed[9]).toMatchObject({ changedSkills: ["demo"], skillErrors: { demo: expect.stringContaining("frontmatter") } });
    expect(parsed[10]).toMatchObject({ changedSkills: ["demo"], skillErrors: {} });
    expect(outputs.slice(11, 13).every(o => o.error && o.text.includes("protected"))).toBe(true);
    expect(JSON.parse(outputs[13]!.text)).toMatchObject({ exitCode: 0, changedSkills: [] });
    const { entries } = await app.skills.history("demo");
    expect(entries.map(entry => entry.by)).toEqual(["alter", "alter", "alter", "alter"]);
    expect(await Promise.all(entries.map(entry => app.skills.version("demo", entry.id).then(row => row.content))))
      .toEqual([invalid, edited, original, ""]);
    await expect(app.skills.get("demo")).rejects.toMatchObject({ status: 404 });
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 12_000);
