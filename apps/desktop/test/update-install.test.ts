import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { installScript, requiresElevation } from "../src/update-install.ts";

const exec = promisify(execFile);

test.skipIf(process.platform === "win32")("uses the normal update path only for a user-owned bundle in a writable parent", async () => {
  const parent = await mkdtemp(join(tmpdir(), "Alter update permissions-"));
  const bundle = join(parent, "Alter.app"), uid = process.getuid!();
  try {
    await mkdir(bundle);
    await expect(requiresElevation(bundle, uid)).resolves.toBe(false);
    await expect(requiresElevation(bundle, uid + 1)).resolves.toBe(true);

    // Root can write to a directory even if its write bits are cleared.
    if (uid !== 0) {
      await chmod(parent, 0o500);
      await expect(requiresElevation(bundle, uid)).resolves.toBe(true);
    }
  } finally {
    await chmod(parent, 0o700);
    await rm(parent, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32").each([false, true])("executes the replacement or restores the old app when the move fails (%s)", async fail => {
  const dir = await mkdtemp(join(tmpdir(), "Alter update 'test'-"));
  try {
    const current = join(dir, "Alter.app"), next = join(dir, "download", "Alter.app"), backup = join(dir, ".Alter.app.old-test");
    await mkdir(current);
    await mkdir(next, { recursive: true });
    await writeFile(join(current, "version"), "0.1.0");
    await writeFile(join(next, "version"), "0.1.1");
    async function tool(name: string, script: string) {
      const file = join(dir, name);
      await writeFile(file, "#!/bin/sh\n" + script, { mode: 0o700 });
      return file;
    }
    const open = await tool("open", `printf '%s\\0' "$@" >"$(dirname "$0")/open-args"`);
    const ditto = await tool("ditto", `exec /bin/cp -R "$1" "$2"`);
    const plutil = await tool("plutil", `printf '%s\\n' '0.1.1'`);
    const codesign = await tool("codesign", `if [ "$2" = "-R" ] && [ "$3" != '=identifier "top.raymor.alter"' ]; then exit 1; fi`);
    const move = fail ? await tool("mv", 'case "$2" in */.alter-update.*/Alter.app) exit 1;; esac\nexec /bin/mv "$@"') : undefined;
    const previous = spawn("/bin/sh", ["-c", "exit 0"]);
    await once(previous, "exit");
    const errorFile = join(dir, "error"), log = join(dir, "update.log"), script = join(dir, "install.sh");
    const env = { ALTER_DESKTOP_SERVER: "http://example.test:4300", ALTER_DESKTOP_LABEL: "", ALTER_NODE_HOME: "/tmp/'node $HOME\nworkspace" };
    const input = { pid: previous.pid!, uid: process.getuid!(), current, next, backup, marker: join(dir, "ready"), log, errorFile,
      elevated: false, requirement: 'identifier "top.raymor.alter"', version: "0.1.1", env,
      commands: { open, move, ditto, plutil, codesign } };
    const elevated = installScript({ ...input, elevated: true, env: { ALTER_DESKTOP_SERVER: env.ALTER_DESKTOP_SERVER } });
    expect(elevated).toContain("with administrator privileges");
    expect(elevated).toContain("errorNumber is -128");
    expect(elevated).not.toContain("ALTER_DESKTOP_LABEL");
    expect(elevated).not.toContain("ALTER_NODE_HOME");

    await writeFile(script, installScript(input));
    if (fail) await expect(exec("/bin/sh", [script])).rejects.toMatchObject({ code: 1 });
    else await exec("/bin/sh", [script]);
    expect(await readFile(join(current, "version"), "utf8")).toBe(fail ? "0.1.0" : "0.1.1");
    await expect(readFile(join(backup, "version"))).rejects.toMatchObject({ code: "ENOENT" });
    const openArgs = (await readFile(join(dir, "open-args"), "utf8")).split("\0").slice(0, -1);
    expect(openArgs).toEqual([
      "--env", `ALTER_DESKTOP_SERVER=${env.ALTER_DESKTOP_SERVER}`, "--env", "ALTER_DESKTOP_LABEL=",
      "--env", `ALTER_NODE_HOME=${env.ALTER_NODE_HOME}`, "-n", "-a", current,
    ]);
    if (fail) {
      expect(await readFile(errorFile, "utf8")).toContain("替换 Alter 失败");
      expect(await readFile(log, "utf8")).toContain("正在恢复旧版本");
    } else await expect(readFile(errorFile)).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
