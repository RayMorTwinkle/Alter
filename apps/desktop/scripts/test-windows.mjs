// Exercise the built package without the user's profile, system Node or registered tasks.
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { archiveBrainData, restoreWindowsBrainLinks, unpackBrainArchive } from "@alter/node-protocol/brain-archive";

assert.equal(process.platform, "win32");
const root = resolve(import.meta.dirname, "../../..");
const bundle = join(root, "apps/desktop/release/win-unpacked");
const program = join(bundle, "Alter.exe"), resources = join(bundle, "resources");
const target = resolve(root, process.env.ALTER_BRAIN_RUNTIME || join(process.env.ALTER_GATEWAY_DATA || "data/gateway", "brain-runtime"), "win32-x64");
const manifest = JSON.parse(await readFile(join(target, "runtime.json"), "utf8"));
const archive = join(target, "runtime.tgz");
assert.equal(createHash("sha256").update(await readFile(archive)).digest("hex"), manifest.sha256);
const work = await mkdtemp(join(resolve(process.argv[2] || tmpdir()), "Alter 桌面验证 "));
const runtime = join(work, "运行包"), bash = join(resources, "portable-git/usr/bin/bash.exe");
const env = {
  SystemRoot: process.env.SystemRoot, TEMP: work, TMP: work, USERPROFILE: work, HOME: work,
  PATH: [join(process.env.SystemRoot, "System32"), join(resources, "portable-git/usr/bin")].join(";"),
  ELECTRON_RUN_AS_NODE: "1", ALTER_BASH_PATH: bash,
};
async function boot(data) {
  const password = randomUUID();
  const child = fork(join(runtime, manifest.entry), {
    cwd: runtime, execPath: program, execArgv: [], windowsHide: true,
    env: { ...env, ALTER_RUNTIME: "development", ALTER_WEB_HOST: "127.0.0.1", ALTER_WEB_PORT: "0",
      ALTER_WEB_PASSWORD: password, ALTER_DATA_DIR: data, ALTER_HEARTBEAT: "off" },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  const exit = once(child, "exit");
  try {
    const [address] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(45000) }),
      exit.then(() => { throw new Error("Brain exited before ready"); }),
    ]);
    assert.equal(address.address, "127.0.0.1");
    const origin = "http://127.0.0.1:" + address.port;
    const auth = await fetch(origin + "/api/login", { method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ password }), signal: AbortSignal.timeout(10000) });
    assert.equal(auth.status, 204);
    const cookie = auth.headers.get("set-cookie").split(";")[0];
    const response = await fetch(origin + "/api/service", { headers: { cookie }, signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200);
    await response.json();
  } finally {
    if (child.connected) child.disconnect();
    const timer = setTimeout(() => child.kill(), 15000);
    try { assert.equal((await exit)[0], 0); } finally { clearTimeout(timer); }
  }
}

try {
  const run = (file, args) => execFileSync(file, args, { cwd: work, env, encoding: "utf8", timeout: 30000, windowsHide: true }).trim();
  assert.match(run(join(resources, "uv.exe"), ["--version"]), /^uv \d/);
  assert.match(run(program, [join(resources, "npm/bin/npm-cli.js"), "--version"]), /^\d+\./);
  assert.match(run(program, [join(resources, "pi/node_modules/@earendil-works/pi-coding-agent/dist/cli.js"), "--version"]), /\d+\.\d+\.\d+/);
  assert.equal(run(bash, ["--noprofile", "--norc", "-c", "printf hello | cat"]), "hello");
  await mkdir(runtime);
  await unpackBrainArchive(archive, runtime, true);
  await restoreWindowsBrainLinks(runtime);
  const data = join(work, "数据"), restored = join(work, "恢复"), file = join(work, "snapshot.tgz");
  await boot(data);
  const marker = randomUUID();
  await writeFile(join(data, "恢复 标记"), marker);
  await archiveBrainData(data, file);
  await mkdir(restored);
  await unpackBrainArchive(file, restored);
  assert.equal(await readFile(join(restored, "恢复 标记"), "utf8"), marker);
  await boot(restored);
  console.log("Windows toolchain, Brain login, shutdown and restore passed.");
} finally {
  await rm(work, { recursive: true, force: true, maxRetries: 5 });
}
