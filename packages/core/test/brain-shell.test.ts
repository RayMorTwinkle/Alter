import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage as say, fauxProvider, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it, vi } from "vitest";
import { answerUserPermission, Requests } from "../src/broker.ts";
import { openAlter } from "../src/main.ts";
import { context, MemoryStorage } from "../src/runtime.ts";
import { submitMessage } from "../src/timeline.ts";

const call = (tool: string, args: Parameters<typeof fauxToolCall>[1]) => say(fauxToolCall(tool, args), { stopReason: "toolUse" });
afterEach(() => vi.unstubAllEnvs());

it("leases Brain shell, reviews literal config writes, and keeps broader commands in the approval broker", async () => {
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
    { command: "cat > config/user.yaml <<'YAML'\nheartbeat: {}\nYAML\n\nprintf '%s' unexpected > other" },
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
  provider.setResponses(Array.from({ length: 20 }, () => (ctx, options, state, model) => {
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
    const pending = async (command: string) => Object.values((await app.harness.snapshot(Requests, app.main.id, context))?.pending ?? {})
      .find(r => !r.checking && r.tool === "brain_bash" && JSON.parse(r.argumentsJson).command === command)?.id;
    await submitMessage(app.main, "检查并修改配置");
    await expect.poll(() => pending(commands[3]!.command), { timeout: 4000 }).toBeDefined();
    expect(JSON.parse(outputs[0]!.text)).toMatchObject({ exitCode: 0, stdout: dir + "\n", timedOut: false });
    expect(JSON.parse(outputs[1]!.text)).toMatchObject({ exitCode: 0 });
    expect(JSON.parse(outputs[2]!.text)).toMatchObject({ exitCode: 0, configError: expect.stringContaining("Invalid YAML") });
    expect(outputs[2]!.error).toBe(true);
    expect(app.settings.heartbeat.intervalHours).toBe(12);
    await answerUserPermission(app.main, { requestId: (await pending(commands[3]!.command))!, decision: "once" });
    await expect.poll(() => pending(commands[4]!.command), { timeout: 4000 }).toBeDefined();
    const result = JSON.parse(outputs[3]!.text);
    expect(result).toMatchObject({ timedOut: true, truncated: true, exitCode: null });
    expect(result.stdout.startsWith(`${dir}\n${dir}\n${skillsDir}\nunset\n`)).toBe(true);
    expect(result.stdout).not.toContain("fixture-private-value");
    expect(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(16_384);
    await answerUserPermission(app.main, { requestId: (await pending(commands[4]!.command))!, decision: "deny" });
    await app.main.waitForIdle(context);
    await expect(readFile(join(dir, "other"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(reviews).toHaveLength(2);
    expect(reviews.every(review => review.statement[0]?.target === "config/user.yaml")).toBe(true);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
