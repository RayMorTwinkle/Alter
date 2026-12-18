import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { installPython, pythonEnv, pythonExecutable, pythonStatus, removePython, shouldGuardSystemPython } from "../src/python.ts";

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

it("does not probe system python and gives an actionable missing-runtime command", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "alter-python-")); folders.push(dir);
  expect(pythonStatus(dir).installed).toBe(false);
  const env = pythonEnv(dir, { PATH: "/usr/bin" });
  const guarded = env.PATH?.split(path.delimiter)[0] === path.join(dir, "python", "guard");
  if (guarded) {
    expect(env.PATH?.split(path.delimiter)[0]).toContain(path.join(dir, "python", "guard"));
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
  const uv = path.join(dir, "fake-uv");
  writeFileSync(uv, `#!/bin/sh\nmkdir -p "$4/bin"\nprintf '#!/bin/sh\\nprintf 1\\n' > "$4/bin/python3"\nchmod +x "$4/bin/python3"\n`, { mode: 0o700 });
  const status = await installPython(dir, { ALTER_UV_PATH: uv });
  expect(status.installed).toBe(true);
  expect(execFileSync(pythonExecutable(dir), ["-c", "print(1)"], { encoding: "utf8" }).trim()).toBe("1");
  expect(removePython(dir).installed).toBe(false);
});

it("reports installing while uv is still running", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "alter-python-")); folders.push(dir);
  const uv = path.join(dir, "slow-uv");
  writeFileSync(uv, `#!/bin/sh\nsleep 0.2\nmkdir -p "$4/bin"\nprintf '#!/bin/sh\\nprintf 1\\n' > "$4/bin/python3"\nchmod +x "$4/bin/python3"\n`, { mode: 0o700 });
  const install = installPython(dir, { ALTER_UV_PATH: uv });
  expect(pythonStatus(dir)).toMatchObject({ installed: false, installing: true });
  await install;
  expect(pythonStatus(dir)).toMatchObject({ installed: true, installing: false });
});
