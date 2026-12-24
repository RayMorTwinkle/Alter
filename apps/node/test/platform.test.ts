import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { configDir, directory, inside, loadConfig, lock, pair, taskDirectory } from "../src/config.ts";
import { codexEnvironment } from "../src/adapters/codex.ts";
import { commandCandidates, killTree, probeExec, spawnTree } from "../src/spawn.ts";
import { desktopCandidates, dsh } from "../src/executor-plugins/dsh.ts";
import { ExecutorRegistry, type DetectOptions } from "../src/executor-plugin.ts";
import { executors } from "../src/executors.ts";
import { Tasks } from "../src/tasks.ts";
import { workspace } from "./helpers.ts";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
function fixture() { const f = workspace(); dirs.push(f.base); return f; }

test("pair/status/roots through CLI, durable identity, mode and token secrecy", () => {
  const f = fixture();
  const env = { ...process.env, HOME: f.base, USERPROFILE: f.base, APPDATA: f.base };
  const dir = configDir(process.platform, f.base, f.base);
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const exec = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });
  const pairArgs = ["pair", "--server", "wss://example.test", "--token", "user.fake-token"];
  expect(exec(...pairArgs, "--name", "猫", "--root", f.root, f.bin)).not.toContain("fake-token");
  const c = loadConfig(dir);
  expect(c).toMatchObject({ name: "猫", server: "https://example.test", roots: [directory(f.root), directory(f.bin)] });
  const model = '["zen","deepseek-v4-flash"]';
  exec("harness", "model", "dsh", model);
  expect(exec(...pairArgs)).toContain(c.nodeId);
  expect(exec("harness", "model", "dsh").trim()).toBe(model);
  exec("harness", "model", "dsh", "--clear");
  expect(loadConfig(dir).models?.dsh).toBeUndefined();
  const shim = path.join(f.bin, "dsh");
  writeFileSync(shim, "");
  exec("harness", "path", "dsh", shim);
  expect(exec(...pairArgs)).toContain(c.nodeId);
  expect(loadConfig(dir).paths?.dsh).toBe(shim);
  exec("harness", "path", "dsh", "--clear");
  expect(exec("harness", "path", "dsh").trim()).toBe("自动查找");
  expect(exec("status")).not.toContain("fake-token");
  if (process.platform !== "win32") expect(statSync(path.join(dir, "config.json")).mode & 0o777).toBe(0o600);
  else {
    const inspect = [
      "$acl = [IO.File]::GetAccessControl($env:ALTER_TEST_CONFIG)",
      "$rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])",
      "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
      "[pscustomobject]@{ protected = $acl.AreAccessRulesProtected; count = $rules.Count; current = $rules[0].IdentityReference.Value -eq $sid; rights = $rules[0].FileSystemRights.ToString(); type = $rules[0].AccessControlType.ToString() } | ConvertTo-Json",
    ].join("\n");
    const acl = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", inspect],
      { encoding: "utf8", env: { ...env, ALTER_TEST_CONFIG: path.join(dir, "config.json") } });
    expect(JSON.parse(acl)).toEqual({ protected: true, count: 1, current: true, rights: "FullControl", type: "Allow" });
  }
  expect(exec("roots", "list").trim().split(/\r?\n/)).toEqual(c.roots);
  exec("roots", "remove", f.root); expect(loadConfig(dir).roots).toEqual([directory(f.bin)]);
  exec("roots", "add", f.root); expect(loadConfig(dir).roots).toEqual([directory(f.bin), directory(f.root)]);
  const bad = spawnSync(process.execPath, [cli, "pair", "--server", "invalid", "--token", "secret-marker"], { env, encoding: "utf8" });
  expect(bad.status).toBe(1); expect(bad.stdout + bad.stderr).not.toContain("secret-marker");
  expect(() => pair(dir, "https://elsewhere.test", "other.token")).toThrow("配对");
});

test("platform directories, drive boundaries, device prefix and UNC case", () => {
  expect(configDir("darwin", "/home/me")).toBe("/home/me/Library/Application Support/alter-node");
  expect(configDir("linux", "/home/me")).toBe("/home/me/.config/alter-node");
  expect(configDir("win32", "C:\\Users\\me", "D:\\Roaming")).toBe("D:\\Roaming\\alter-node");
  expect([...commandCandidates("codex", { Path: 'relative;"D:\\Node JS";C:\\bin', PATHEXT: ".EXE;.CMD" }, "win32")])
    .toEqual(["D:\\Node JS\\codex.EXE", "D:\\Node JS\\codex.CMD", "C:\\bin\\codex.EXE", "C:\\bin\\codex.CMD"]);
  const win = (root: string, cwd: string) => inside(root, cwd, "win32");
  expect(win("C:\\代码", "\\\\?\\c:\\代码\\app")).toBe(true);
  expect(win("\\\\server\\share\\Code", "\\\\?\\UNC\\SERVER\\share\\code\\Sub")).toBe(true);
  expect(win("C:\\Code", "C:\\Code2")).toBe(false);
  expect(win("C:\\Code", "D:\\Code")).toBe(false);
  expect(win("C:\\Code", "C:\\Code\\..\\else")).toBe(false);
});

test("realpath rejects symlinks and junctions that escape the root", () => {
  const f = fixture(), root = directory(f.root);
  mkdirSync(path.join(root, "..local"));
  symlinkSync(f.bin, path.join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
  expect(taskDirectory([root])).toBe(root);
  expect(taskDirectory([root], path.join(root, "..local"))).toBe(path.join(root, "..local"));
  expect(() => taskDirectory([root], path.join(root, "escape"))).toThrow("roots");
  expect(() => taskDirectory([], undefined)).toThrow();
  expect(() => taskDirectory([root], ".")).toThrow();
});

test("probes only the supplied executables, including .cmd shims on Windows", async () => {
  const f = fixture();
  if (process.platform === "win32") writeFileSync(path.join(f.bin, "claude.ps1"), "exit 1");
  const detected = await executors.detect({ HOME: f.base, PATH: [f.bin, path.dirname(process.execPath)].join(path.delimiter), PATHEXT: ".PS1;.CMD;.EXE",
    ANTHROPIC_API_KEY: "fake", OPENAI_API_KEY: "fake" });
  expect(detected).toMatchObject([{ id: "claude-code", available: true, version: "1.2.3" },
    { id: "codex", available: true, version: "1.2.3" }, { id: "opencode", available: true, sessions: true, version: "1.2.3" },
    { id: "dsh", available: true, sessions: true, version: "1.2.3" }, { id: "pi", available: false }]);
  expect((await executors.detect({ HOME: f.base, PATH: "" }, undefined, {}, { desktop: async () => [] }))
    .every(h => h.state === "missing" && !h.available && h.detail)).toBe(true);
});

test("falls back to a desktop app's bundled CLI and honours a configured path", async () => {
  const f = fixture();
  const dsh = f.harnesses.find(h => h.id === "dsh")!.executable!;
  const offPath = async (id: string) => id === "dsh" ? [path.join(f.root, "missing"), dsh] : [];
  const found = await executors.detect({ HOME: f.base, PATH: "" }, undefined, {}, { desktop: offPath });
  expect(found.find(h => h.id === "dsh")).toMatchObject({ available: true, executable: dsh });
  expect(found.find(h => h.id === "codex")?.available).toBe(false);
  const configured = await executors.detect({ HOME: f.base, PATH: "", OPENAI_API_KEY: "fake" }, undefined,
    { codex: dsh, opencode: path.join(f.root, "nope") }, { desktop: async () => [] });
  expect(configured.find(h => h.id === "codex")).toMatchObject({ available: true, executable: dsh });
  expect(configured.find(h => h.id === "opencode")?.detail).toContain("不存在");
});

test.skipIf(process.platform === "win32")("dsh reports missing Node.js and can fall back to its bundled desktop runtime", async () => {
  const f = fixture();
  const npm = path.join(f.bin, "dsh"), bundled = path.join(f.root, "bundled-dsh");
  writeFileSync(path.join(f.bin, "node"), `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec '/usr/bin/false' "$@"\n`, { mode: 0o700 });
  writeFileSync(bundled, `#!/bin/sh\n[ -z "\${ELECTRON_RUN_AS_NODE+x}" ] || exit 91\necho 'dsh 1.2.3'\n`, { mode: 0o700 });
  const env = { HOME: f.base, PATH: f.bin, ELECTRON_RUN_AS_NODE: "1" };
  const registry = new ExecutorRegistry([dsh]);
  expect(await registry.detect(env, undefined, {}, { desktop: async () => [] })).toMatchObject([
    { state: "needs_setup", reason: "需要安装 Node.js", available: false, executable: npm },
  ]);
  const desktop = async () => [bundled];
  expect(await registry.detect(env, undefined, {}, { desktop })).toMatchObject([
    { state: "ready", executable: bundled, version: "1.2.3" },
  ]);
  expect(await registry.detect(env, undefined, { dsh: bundled }, { desktop })).toMatchObject([
    { state: "ready", executable: bundled, version: "1.2.3" },
  ]);
});

test.skipIf(process.platform === "win32")("dsh diagnoses an old Node.js using the symlinked CLI's package engines", async () => {
  const f = fixture();
  const executable = path.join(f.bin, "dsh"), cli = path.join(f.base, "lib", "dsh", "dist", "bin", "dsh");
  const manifest = path.join(f.base, "lib", "dsh", "package.json");
  mkdirSync(path.dirname(cli), { recursive: true });
  writeFileSync(cli, "#!/bin/sh\necho 'dsh 1.2.3'\n", { mode: 0o700 });
  rmSync(executable);
  symlinkSync(cli, executable);
  writeFileSync(manifest, JSON.stringify({ engines: { node: ">=24.9.0" } }));
  const node = path.join(f.bin, "node");
  writeFileSync(node, "#!/bin/sh\necho v22.16.0\n", { mode: 0o700 });
  const env = { HOME: f.base, PATH: f.bin };
  const registry = new ExecutorRegistry([dsh]);
  const options = { desktop: async () => [] };
  const reason = "DeepSeek Harness 需要 Node.js 24.9 以上（当前 22.16.0）";
  expect(await registry.detect(env, undefined, {}, options)).toMatchObject([
    { executable, available: false, state: "needs_setup", reason, detail: reason },
  ]);
  writeFileSync(node, "#!/bin/sh\necho v24.9.0\n");
  expect(await registry.detect(env, undefined, { dsh: executable }, options)).toMatchObject([
    { executable, state: "ready", version: "1.2.3" },
  ]);
  writeFileSync(node, "#!/bin/sh\necho v22.16.0\n");
  writeFileSync(manifest, JSON.stringify({ engines: { node: ">=24.9.0 <25" } }));
  expect(await registry.detect(env, undefined, {}, options)).toMatchObject([{ state: "ready", version: "1.2.3" }]);
});

test.skipIf(process.platform === "win32")("dsh uses the highest compatible Node.js from version-manager bins", async () => {
  const f = fixture();
  writeFileSync(path.join(f.base, "package.json"), JSON.stringify({ engines: { node: ">=24.9.0" } }));
  const executable = path.join(f.bin, "dsh");
  writeFileSync(executable, '#!/bin/sh\nnode --version\n');
  const pathNode = path.join(f.bin, "node");
  const registry = new ExecutorRegistry([dsh]);
  const env = { HOME: f.base, PATH: f.bin };
  const versions = new Map<string, string>();
  const installNode = (file: string, version: string) => {
    versions.set(file, `v${version}`);
    writeFileSync(file, `#!/bin/sh\necho v${version}\n`, { mode: 0o700 });
  };
  const options: DetectOptions = { desktop: async () => [], async exec(file, args, options) {
    if (file === executable) return probeExec(file, args, options);
    return { code: 0, stdout: versions.get(file) ?? "", stderr: "" };
  } };
  installNode(pathNode, "22.16.0");
  for (const [dir, version] of [
    [".local/share/fnm/aliases/default/bin", "24.9.0"],
    [".local/share/fnm/node-versions/v24.10.0/installation/bin", "24.10.0"],
    [".nvm/versions/node/v24.11.0/bin", "24.11.0"],
    [".volta/bin", "25.0.0"],
  ] as const) {
    const nodeBin = path.join(f.base, dir);
    mkdirSync(nodeBin, { recursive: true });
    installNode(path.join(nodeBin, "node"), version);
    expect(await registry.detect(env, undefined, {}, options)).toMatchObject([
      { state: "ready", version, nodeBin },
    ]);
  }
  const stalled: DetectOptions = { ...options, exec(file, args, opts) {
    if (file === pathNode || file.includes("aliases")) return new Promise(() => {});
    return options.exec!(file, args, opts);
  } };
  expect(await registry.detect(env, undefined, {}, stalled)).toMatchObject([{ state: "ready", version: "25.0.0" }]);
  rmSync(pathNode);
  expect(await registry.detect(env, undefined, {}, options)).toMatchObject([
    { state: "ready", version: "25.0.0" },
  ]);
  installNode(pathNode, "24.9.0");
  expect(await registry.detect(env, undefined, {}, options)).toMatchObject([
    { state: "ready", version: "24.9.0" },
  ]);
});

test("desktop candidates point at the bundled DeepSeek Harness CLI", async () => {
  expect(await desktopCandidates({ HOME: "/Users/me" }, "darwin")).toEqual([
    "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
    "/Users/me/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"]);
  expect(await desktopCandidates({}, "linux")).toEqual([]);
});

test("the harness wrapper preserves argument boundaries and Unicode", async () => {
  const f = fixture();
  const args = ["中文 目录", '名称="two words"', "A & B", "C:\\有空格 的路径\\", ""];
  const child = spawnTree(f.harnesses[0]!.executable!, ["--echo-argv", ...args], f.root);
  let output = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  child.stdin.end();
  expect((await once(child, "close"))[0]).toBe(0);
  expect(JSON.parse(output)).toEqual(args);
});

test.skipIf(process.platform === "win32").each(["EPERM", "ESRCH"])("kills the child directly when the process group returns %s", async code => {
  const child = spawnTree(process.execPath, ["-e", "setInterval(() => {}, 10000)"]);
  const closed = once(child, "close");
  const pid = child.pid!;
  const signalProcess = process.kill;
  const kill = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
    if (target === -pid) throw Object.assign(new Error(`kill ${code}`), { code });
    return signalProcess(target, signal);
  });
  try {
    await killTree(child);
    expect(kill).toHaveBeenCalledWith(-pid, "SIGKILL");
    expect(kill).toHaveBeenCalledWith(pid, "SIGKILL");
    expect(await closed).toEqual([null, "SIGKILL"]);
  } finally {
    kill.mockRestore();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
});

test("journal survives a torn tail, reports an interrupted host once and preserves the terminal ack", () => {
  const f = fixture();
  const t = new Tasks(f.dir, [], () => {});
  const id = "../opaque:task";
  t.box.append(id, { type: "task.event", kind: "text", text: "最后的输出" });
  t.box.append("normal", { type: "task.event", kind: "status", text: "started" });
  appendFileSync(path.join(f.dir, "outbox/normal.jsonl"), '{"seq":2');
  const recovered = new Tasks(f.dir, [], () => {});
  expect(recovered.box.tasks()).toEqual(expect.arrayContaining([{ taskId: id, state: "ended", lastSeq: 2 }]));
  expect(recovered.box.journals.get(id)?.at(-1)).toMatchObject({ reportSource: "failure", report: { summary: expect.stringContaining("最后的输出") } });
  expect(existsSync(path.join(f.dir, "opaque:task.jsonl"))).toBe(false);
  recovered.replay({ normal: 2 });
  const restarted = new Tasks(f.dir, [], () => {});
  expect(restarted.box.known("normal")).toBe(true); expect(restarted.box.tasks()).toHaveLength(1);
  expect(restarted.box.journals.get(id)).toHaveLength(2);
  const release = lock(f.dir, "run");
  try { expect(() => lock(f.dir, "run")).toThrow(); } finally { release(); }
});

test("standalone Codex uses its own Windows sandbox without inheriting the parent app package", () => {
  const env = { CODEX_WINDOWS_REGISTERED_CORE: "1", CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY: "app", CODEX_HOME: "C:/本地 配置", CODEX_PERMISSION_PROFILE: "restricted" };
  expect(codexEnvironment("D:/工具/codex.cmd", env, "win32")).toEqual({ CODEX_HOME: env.CODEX_HOME, CODEX_PERMISSION_PROFILE: "restricted" });
  expect(codexEnvironment("C:/Program Files/WindowsApps/Codex/app/codex.exe", env, "win32")).toBe(env);
  expect(codexEnvironment("/bin/codex", env, "darwin")).toBe(env);
});
