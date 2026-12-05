import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { prependSearchPath } from "@alter/task-workspace/login-path";
import { afterEach, expect, it, vi } from "vitest";
import { parseHarnessVersion } from "../../node/src/spawn.ts";
import { harnessPackages, installHarness, installPiOnStartup, listHarnesses, writeNodeShim } from "../src/harnesses.ts";

function fixture(cleanup: (fn: () => void) => void) {
  const dir = mkdtempSync(path.join(tmpdir(), "alter harness-"));
  cleanup(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => vi.unstubAllEnvs());

it("only offers the supported npm packages", () => {
  expect(harnessPackages).toEqual({ "claude-code": "@anthropic-ai/claude-code", codex: "@openai/codex", opencode: "opencode-ai",
    pi: "@earendil-works/pi-coding-agent" });
});

it("puts the tools bin first and uses only absolute PATH entries", () => {
  const bin = path.resolve("Application Support/Alter/tools/bin"), local = path.resolve("local/bin"), system = path.resolve("system/bin");
  expect(prependSearchPath(bin, [local, "", "relative", bin, system, local].join(path.delimiter)))
    .toBe([bin, local, system].join(path.delimiter));
  expect(prependSearchPath(bin, "")).toBe(bin);
});

it.each([
  ["codex-cli 0.174.0\n", "0.174.0"],
  ["2.1.337 (Claude Code)", "2.1.337"],
  ["\x1b[32mv1.19.6-rc.1+build.4\x1b[0m", "1.19.6-rc.1+build.4"],
  ["unknown version", undefined],
])("parses %j as %j", (output, expected) => {
  expect(parseHarnessVersion(output)).toBe(expected);
});

it.skipIf(process.platform === "win32")("rewrites an executable Node shim and preserves the binary path and arguments", ({ onTestFinished }) => {
  const tools = fixture(onTestFinished);
  const oldProgram = path.join(tools, "previous app"), newProgram = path.join(tools, "Alter's $new app");
  writeFileSync(newProgram, '#!/bin/sh\nprintf "%s\\n" "$ELECTRON_RUN_AS_NODE" "$@"\n', { mode: 0o700 });
  writeNodeShim(tools, oldProgram);
  writeNodeShim(tools, newProgram);
  const args = ["version with spaces", "'quoted'", "$literal"];
  expect(execFileSync(path.join(tools, "bin/node"), args, { encoding: "utf8" })).toBe(["1", ...args, ""].join("\n"));
});

it.skipIf(process.platform === "win32")("detects managed and external commands with the same PATH used for probing", async ({ onTestFinished }) => {
  const tools = fixture(onTestFinished), external = fixture(onTestFinished);
  vi.stubEnv("PATH", `${external}:/usr/bin:/bin`);
  writeNodeShim(tools, process.execPath);
  const codex = path.join(tools, "bin/codex"), claude = path.join(external, "claude");
  writeFileSync(codex, '#!/usr/bin/env node\nconsole.log("codex-cli 1.2.3");\n', { mode: 0o700 });
  writeFileSync(path.join(external, "codex"), '#!/bin/sh\necho 9.9.9\n', { mode: 0o700 });
  writeFileSync(claude, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const list = await listHarnesses(tools);
  expect(list).toEqual([
    { id: "claude-code", name: "Claude Code", installed: true, version: null, path: claude, managed: false, installable: true },
    { id: "codex", name: "Codex", installed: true, version: "1.2.3", path: codex, managed: true, installable: true },
    { id: "opencode", name: "OpenCode", installed: false, version: null, path: null, managed: false, installable: true },
    expect.objectContaining({ id: "dsh", installable: false }),
    { id: "pi", name: "内置 pi", installed: false, version: null, path: null, managed: false, installable: true },
  ]);
  expect((await listHarnesses(tools, { codex: path.join(external, "codex") }))[1])
    .toMatchObject({ version: "9.9.9", managed: false });
});

it.skipIf(process.platform === "win32")("installs missing pi at paired startup and recognizes all discovery paths", async ({ onTestFinished }) => {
  const nodeHome = fixture(onTestFinished), tools = fixture(onTestFinished), external = fixture(onTestFinished);
  vi.stubEnv("PATH", external);
  const npmCli = path.join(tools, "npm.cjs"), attempts = path.join(tools, "attempts");
  const installable = '#!/bin/sh\necho 1.8.0\n';
  writeFileSync(npmCli, `
    const fs = require("node:fs");
    fs.appendFileSync("attempts", process.argv.at(-1) + "\\n");
    fs.writeFileSync("bin/pi", ${JSON.stringify(installable)}, { mode: 0o700 });
  `);
  const config = { server: "https://alter.test", token: "user.fake", name: "node", nodeId: "node", roots: [] };
  const refresh = vi.fn(async () => {});
  const options = { tools, npmCli, program: process.execPath, refresh };
  await installPiOnStartup(nodeHome, undefined, options);
  for (const bin of [external, path.join(nodeHome, "tools/bin"), path.join(tools, "bin")]) {
    mkdirSync(bin, { recursive: true });
    const pi = path.join(bin, "pi");
    writeFileSync(pi, installable, { mode: 0o700 });
    await installPiOnStartup(nodeHome, config, options);
    rmSync(pi);
  }
  expect(existsSync(attempts)).toBe(false);
  await installPiOnStartup(nodeHome, config, options);
  expect(refresh).toHaveBeenCalledOnce();
  expect(readFileSync(attempts, "utf8")).toBe("@earendil-works/pi-coding-agent@latest\n");
  expect((await listHarnesses(tools)).find(h => h.id === "pi")).toMatchObject({ installed: true, version: "1.8.0", managed: true });
});

it.skipIf(process.platform === "win32")("logs a failed automatic install once and lets a later startup try again", async ({ onTestFinished }) => {
  const tools = fixture(onTestFinished);
  vi.stubEnv("PATH", tools);
  const npmCli = path.join(tools, "npm.cjs");
  writeFileSync(npmCli, 'require("node:fs").appendFileSync("attempts", "1"); process.exit(1);');
  const config = { server: "https://alter.test", token: "user.fake", name: "node", nodeId: "node", roots: [] };
  const refresh = vi.fn(async () => {});
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const options = { tools, npmCli, program: process.execPath, refresh };
  await installPiOnStartup(tools, config, options);
  expect(log).toHaveBeenCalledOnce();
  expect(refresh).not.toHaveBeenCalled();
  expect(readFileSync(path.join(tools, "attempts"), "utf8")).toBe("1");
  await installPiOnStartup(tools, config, options);
  expect(readFileSync(path.join(tools, "attempts"), "utf8")).toBe("11");
});

it.skipIf(process.platform === "win32")("queues installs, streams output, and recovers after npm fails", async ({ onTestFinished }) => {
  const tools = fixture(onTestFinished), npmCli = path.join(tools, "npm.cjs");
  writeFileSync(npmCli, `
    const fs = require("node:fs"), path = require("node:path");
    const [, , verb, mode, flag, prefix, , , pkg] = process.argv;
    if (verb !== "install" || mode !== "-g" || flag !== "--prefix" || fs.realpathSync(prefix) !== process.cwd() ||
        process.env.ELECTRON_RUN_AS_NODE !== "1" || !process.env.PATH.startsWith(path.join(prefix, "bin") + ":")) process.exit(2);
    if (pkg === "@openai/codex@latest" && !fs.existsSync("retry")) {
      fs.writeFileSync("retry", "");
      console.error("npm error code EAI_AGAIN");
      process.exit(1);
    }
    const name = { "@openai/codex@latest": "codex", "opencode-ai@latest": "opencode" }[pkg];
    fs.writeFileSync(path.join(prefix, "bin", name), '#!/bin/sh\\necho 1.2.3\\n', { mode: 0o700 });
    process.stdout.write("first\\r\\nlast");
  `);
  const progress = vi.fn(), refresh = vi.fn(async () => {});
  const options = { tools, program: process.execPath, npmCli, progress, refresh };

  const first = expect(installHarness("codex", options)).rejects.toThrow("安装 Codex 失败（EAI_AGAIN）");
  const second = installHarness("opencode", options);
  await expect(installHarness("opencode", options)).rejects.toThrow("已在安装队列中");
  await expect(installHarness("dsh", options)).rejects.toThrow("需要手动安装");
  await expect(installHarness("__proto__", options)).rejects.toThrow("未知的代理类型");
  await first;
  await second;
  await installHarness("codex", options);

  expect(progress.mock.calls.map(([p]) => p)).toEqual([
    { id: "codex", line: "npm error code EAI_AGAIN" },
    { id: "opencode", line: "first" }, { id: "opencode", line: "last" },
    { id: "codex", line: "first" }, { id: "codex", line: "last" },
  ]);
  expect(refresh).toHaveBeenCalledTimes(2);
});
