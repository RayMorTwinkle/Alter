import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { nodeModelPath } from "@alter/node-protocol";
import { expect, test, vi } from "vitest";
import type { ProbeExec } from "../src/spawn.ts";
import type { Config } from "../src/config.ts";
import { executors } from "../src/executors.ts";
import { workspace } from "./helpers.ts";

function fixture(onTestFinished: (fn: () => void) => void) {
  const f = workspace();
  onTestFinished(() => rmSync(f.base, { force: true, recursive: true }));
  const env = { HOME: f.base, USERPROFILE: f.base, PATH: path.dirname(process.execPath) };
  const executable = f.harnesses[0]!.executable!;
  const paths = { "claude-code": executable, codex: executable, opencode: executable, dsh: executable, pi: executable };
  const write = (file: string, content: string) => {
    const target = path.join(f.base, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  // The simulated Unix probes look for an extensionless node on a POSIX PATH.
  if (process.platform === "win32") {
    write("bin/node", "");
    env.PATH = path.join(f.base, "bin").slice(2).replaceAll("\\", "/");
  }
  return { env, paths, write };
}

const config = { server: "http://localhost", token: "user.test", nodeId: "test", name: "test", roots: [],
  models: { pi: "missing/pi" } } satisfies Config;

const output = (stdout: string, code = 0) => ({ code, stdout, stderr: "" });

test("distinguishes missing executables and missing setup without reading credentials", async ({ onTestFinished }) => {
  const { env, paths, write } = fixture(onTestFinished);
  write(".codex/config.toml", "# comment\nmodel = 'gpt-current' # default\n[profiles.other]\nmodel = 'other'");
  const exec = vi.fn<ProbeExec>(async (_file, args) => output(args[0] === "models" ? "opencode/free-model" : "1.2.3"));
  const probe = () => executors.detect(env, undefined, paths, { platform: "linux", exec });
  expect(await probe()).toMatchObject([
    { state: "needs_setup", available: false, reason: "未登录 Claude Code", sessions: true },
    { state: "needs_setup", available: false, reason: "未登录 Codex", models: ["gpt-current"] },
    { state: "needs_setup", available: false, reason: "opencode 未配置可用的模型供应商" },
    { state: "ready", available: true, reason: "未检测登录" },
    { state: "needs_setup", available: false, reason: "没有可用模型" },
  ]);
  // Contents are deliberately invalid for the corresponding credential formats.
  for (const file of [".claude/.credentials.json", ".codex/auth.json", ".local/share/opencode/auth.json", ".dsh/.credentials.yaml"])
    write(file, "dummy credentials");
  const detected = await probe();
  expect(detected.slice(0, 4).every(h => h.state === "ready" && h.available)).toBe(true);
  expect(detected[3]!.reason).toBeUndefined();
  expect(exec.mock.calls.every(([, args]) => ["--version", "models"].includes(args[0]!))).toBe(true);
  const missing = await executors.detect({ ...env, PATH: "" }, undefined, {}, { desktop: async () => [], exec });
  expect(missing.every(h => h.state === "missing" && !h.available && h.reason)).toBe(true);
});

test("checks the macOS keychain by service and reports the configured model catalog", async ({ onTestFinished }) => {
  const { env, paths } = fixture(onTestFinished);
  const exec = vi.fn<ProbeExec>(async (file, args) => {
    if (file === "/usr/bin/security") return output("");
    return output(args[0] === "models" ? "openai/gpt-test\nopenai/gpt-test\nlocal/model" : "1.2.3");
  });
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data: [{ id: "test/pi" }] }));
  onTestFinished(() => { fetch.mockRestore(); });
  const detected = await executors.detect({ ...env, OPENAI_API_KEY: "fake" }, undefined, paths, {
    platform: "darwin", exec, config,
  });
  expect(exec).toHaveBeenCalledWith("/usr/bin/security", ["find-generic-password", "-s", "Claude Code-credentials"],
    expect.objectContaining({ discardOutput: true }));
  expect(detected).toMatchObject([
    { state: "ready" }, { state: "ready" }, { state: "ready", models: ["openai/gpt-test", "local/model"] },
    { state: "ready" }, { state: "needs_setup", available: false, models: ["test/pi"], reason: "固定模型不在可用模型列表中" },
  ]);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([config.server + nodeModelPath + "/models"]);
});

test("reports failed and timed-out checks as needs_setup", async ({ onTestFinished }) => {
  const { env, paths } = fixture(onTestFinished);
  const exec: ProbeExec = async (file, args, { signal }) => {
    if (file === "/usr/bin/security") throw new Error("do not publish command output");
    if (args[0] === "models") return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    return output("1.2.3");
  };
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("private detail"));
  onTestFinished(() => { fetch.mockRestore(); });
  const detected = await executors.detect(env, undefined, paths, { platform: "darwin", exec, config });
  expect(detected[0]).toMatchObject({ state: "needs_setup", available: false, reason: "claude 配置探测失败" });
  expect(detected[2]).toMatchObject({ state: "needs_setup", available: false, reason: "opencode 配置探测超时" });
  expect(detected[4]).toMatchObject({ state: "needs_setup", available: false, reason: "没有可用模型（模型列表探测失败）" });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([config.server + nodeModelPath + "/models"]);
}, 10_000);
