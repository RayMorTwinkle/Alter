import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { findUv, downloadUvBinary } from "../src/uv.ts";
import { describeSettings } from "../src/settings.ts";
import { brainPythonPath, installPython, pythonEnv, pythonExecutable, pythonStatus, removePython, shouldGuardSystemPython } from "../src/python.ts";

function fixtureUv(dir: string, slow = false) {
  if (process.platform === "win32") {
    const uv = path.join(dir, slow ? "slow.exe" : "uv.exe");
    const compiler = path.join(process.env.SystemRoot!, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
    execFileSync(compiler, ["/nologo", "/out:" + uv, path.join(import.meta.dirname, "fixtures/python.cs")], { windowsHide: true });
    return uv;
  }
  const uv = path.join(dir, "uv");
  writeFileSync(uv, "#!/bin/sh\nset -e\n" + (slow ? "sleep 0.2\n" : "") +
    "/bin/mkdir -p \"$4/bin\"\nprintf '#!/bin/sh\\necho 1\\n' > \"$4/bin/python3\"\n/bin/chmod +x \"$4/bin/python3\"\n", { mode: 0o700 });
  return uv;
}

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

it("finds uv in a common install directory when PATH omits it", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "alter-python-")); folders.push(dir);
  const bin = path.join(dir, ".local", "bin"); mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, process.platform === "win32" ? "uv.exe" : "uv"), "#!/bin/sh\n", { mode: 0o700 });
  expect(findUv(dir, { PATH: "" }, [bin])).toBe(path.join(bin, process.platform === "win32" ? "uv.exe" : "uv"));
});

it("does not probe system python and gives an actionable missing-runtime command", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "alter-python-")); folders.push(dir);
  expect(pythonStatus(dir).installed).toBe(false);
  const env = pythonEnv(dir, { PATH: "/usr/bin" });
  const guarded = env.PATH?.split(path.delimiter)[0] === path.join(dir, "python-guard");
  if (guarded) {
    expect(env.PATH?.split(path.delimiter)[0]).toContain(path.join(dir, "python-guard"));
    expect(() => execFileSync("python3", ["-c", "print(1)"], { env, stdio: "pipe" })).toThrow();
  } else expect(env.PATH).toBe("/usr/bin");
});

it.each([
  ["linux", false, false, false], ["darwin", false, false, true], ["darwin", true, false, false], ["win32", false, false, true], ["win32", false, true, false],
] as const)("classifies %s system Python without executing it", (platform, xcodeTools, windowsPython, guarded) => {
  expect(shouldGuardSystemPython(platform, xcodeTools, windowsPython)).toBe(guarded);
});

it("installs through uv into the managed venv and removes it", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "alter-python-")); folders.push(dir);
  const uv = fixtureUv(dir, false);
  const shellPath = brainPythonPath(dir, { PATH: "" });
  const status = await installPython(dir, { ALTER_UV_PATH: uv });
  expect(execFileSync(process.platform === "win32" ? "python.exe" : "python3", ["-c", "print(1)"], { env: { PATH: shellPath }, encoding: "utf8" }).trim()).toBe("1");
  expect(status.installed).toBe(true);
  expect(execFileSync(pythonExecutable(dir), ["-c", "print(1)"], { encoding: "utf8" }).trim()).toBe("1");
  expect(removePython(dir).installed).toBe(false);
});

it("reports installing while uv is still running", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "alter-python-")); folders.push(dir);
  const uv = fixtureUv(dir, true);
  const install = installPython(dir, { ALTER_UV_PATH: uv });
  expect(pythonStatus(dir)).toMatchObject({ installed: false, installing: true });
  await install;
  expect(pythonStatus(dir)).toMatchObject({ installed: true, installing: false });
});

it("falls back to download and publishes both stages before success", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "alter-python-")); folders.push(dir);
  const stages: string[] = [];
  const notify = () => stages.push(pythonStatus(dir).detail);
  const pending = installPython(dir, { HOME: dir, PATH: "" }, { common: [], notify, async download(home) {
    return fixtureUv(home);
  } });
  notify();
  expect((await pending).installed).toBe(true);
  expect(stages).toEqual([expect.stringContaining("下载 uv"), expect.stringContaining("安装 Python")]);
});

it("reports a single bounded error and offers retry when uv fails", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "alter-python-")); folders.push(dir);
  await expect(installPython(dir, { PATH: "" }, { common: [], download: async () => { throw new Error("offline"); } })).rejects.toThrow("offline");
  const config = { roots: [], server: "", nodeId: "", name: "", token: "" };
  const item = describeSettings(config, [], true, undefined, dir).groups.find(g => g.id === "runtime")!.items[0]!;
  expect(item).toMatchObject({ state: "error", actions: [{ id: "install" }] });
  expect(item.detail?.match(/Python 安装失败/g)).toHaveLength(1);
});

it("rejects corrupt release bytes before extraction", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "alter-python-")); folders.push(dir);
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response("bad archive");
    await expect(downloadUvBinary(dir)).rejects.toThrow("SHA-256");
  } finally { globalThis.fetch = original; }
});
