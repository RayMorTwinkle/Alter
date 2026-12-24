#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { configDir, directory, inside, loadConfig, loadRunConfig, lock, pair, readNodeStatus, saveConfig, unpair, Unpaired } from "./config.ts";
import { loginDevice, pairDevice } from "./pairing.ts";
import { initializeLoginPath, prependSearchPath } from "@alter/task-workspace/login-path";
import { detectGh } from "./spawn.ts";
import { overrideValue, settingMap } from "./executor-plugin.ts";

async function help() {
  const { executors } = await import("./executors.ts");
  const harnessHelp = (field: keyof typeof settingMap) => Array.from(executors.values())
    .filter(plugin => plugin.settings.some(setting => setting.field === field)).map(plugin => plugin.id).join("|");
  return `alter-node login --server <url> --username <用户名> [--name <名称>] [--root <目录> ...]
alter-node pair --server <url> (--token <token> | --code <配对码>) [--name <名称>] [--root <目录> ...]
alter-node unpair
alter-node brain enable --server <url> --code <配对码> [--name <名称>]
alter-node brain disable [--discard-local]
alter-node brain status
alter-node run
alter-node status
alter-node roots list | add <目录> | remove <目录>
alter-node harness model <${harnessHelp("model")}> [<值>|--clear]
alter-node harness path <${harnessHelp("path")}> [<可执行文件>|--clear]
alter-node install-service | uninstall-service`;
}

async function readPassword() {
  const terminal = !!process.stdin.isTTY;
  // With no readline output, terminal input is edited but never echoed.
  const input = createInterface({ input: process.stdin, terminal, crlfDelay: Infinity });
  if (terminal) process.stderr.write("密码：");
  try {
    for await (const line of input) {
      if (line) return line;
      break;
    }
    throw new Error("需要密码");
  } finally {
    input.close();
    if (terminal) process.stderr.write("\n");
  }
}

async function main([cmd, ...args]: string[]) {
  const dir = configDir();
  if (!cmd || cmd === "--help") { console.log(await help()); return; }
  if (cmd === "brain") {
    const { enableBrain, disableBrain, brainStatus } = await import("./brain.ts");
    const [action, ...flags] = args;
    if (action === "status" && !flags.length) {
      const status = brainStatus(dir);
      console.log(JSON.stringify({ location: status.enabled ? "local" : "cloud", ...status }, null, 2));
      return;
    }
    if (action === "enable") {
      const { values: { server, code, name } } = parseArgs({ args: flags,
        options: { server: { type: "string" }, code: { type: "string" }, name: { type: "string" } } });
      if (!server || !code) throw new Error(await help());
      await enableBrain(dir, { server, code, name });
      console.log("已启用本地 Brain。运行 alter-node run 保持本地 Brain 和中转在线。");
      return;
    }
    if (action === "disable") {
      const { values } = parseArgs({ args: flags, options: { "discard-local": { type: "boolean" } } });
      await disableBrain(dir, values["discard-local"]);
      console.log("Brain 已改回云端，请重新配对节点。");
      return;
    }
    throw new Error(await help());
  }
  if (cmd === "unpair" && !args.length) { unpair(dir); console.log("已解绑节点"); return; }
  if (cmd === "pair" || cmd === "login") {
    // Accept both repeated --root and several consecutive values after --root.
    const flags: string[] = [];
    for (let i = 0; i < args.length; i++) {
      flags.push(args[i]!);
      if (args[i] !== "--root") continue;
      if (!args[i + 1] || args[i + 1]!.startsWith("--")) throw new Error("--root 需要目录");
      flags.push(args[++i]!);
      while (args[i + 1] && !args[i + 1]!.startsWith("--")) flags.push("--root", args[++i]!);
    }
    let v;
    try { v = parseArgs({ args: flags, options: { server: { type: "string" }, username: { type: "string" },
      token: { type: "string" }, code: { type: "string" },
      name: { type: "string" }, root: { type: "string", multiple: true } } }).values; }
    catch { throw new Error("配对参数无效，参见 --help"); }
    if (!v.server) throw new Error("需要 --server");
    const options = { dir, server: v.server, name: v.name, roots: v.root };
    if (cmd === "login") {
      if (!v.username) throw new Error("需要 --username");
      if (v.token !== undefined || v.code !== undefined) throw new Error("login 仅接受账号密码");
      const { config } = await loginDevice({ ...options, username: v.username, password: await readPassword() });
      console.log("已保存配对配置", config.name, config.nodeId); return;
    }
    if (v.username !== undefined) throw new Error("--username 仅用于 login");
    if ((v.token === undefined) === (v.code === undefined) || !(v.token || v.code)) throw new Error("需要且只接受 --token 或 --code");
    const c = v.code ? (await pairDevice({ ...options, code: v.code })).config : pair(dir, v.server, v.token!, v.name, v.root);
    console.log("已保存配对配置", c.name, c.nodeId); return;
  }
  if (cmd === "harness") {
    const { executors } = await import("./executors.ts");
    const [op, id, value] = args;
    if ((op !== "model" && op !== "path") || !id || !executors.get(id)?.settings.some(setting => setting.field === op) || args.length > 3 || value?.trim() === "") throw new Error(await help());
    const release = lock(dir, "config");
    try {
      const c = loadConfig(dir);
      const field = settingMap[op];
      if (value === undefined) { console.log(overrideValue(c[field], id) ?? (op === "model" ? "使用代理默认模型" : "自动查找")); return; }
      const map = c[field] ??= {};
      if (value === "--clear") delete map[id];
      else if (op === "path" && !existsSync(path.resolve(value))) throw new Error("文件不存在：" + value);
      else map[id] = op === "path" ? path.resolve(value) : value;
      saveConfig(dir, c);
    } finally { release(); }
    return;
  }
  if (cmd === "roots") {
    const [op, arg] = args;
    const release = lock(dir, "config");
    try {
      const c = loadConfig(dir);
      if (op === "list" && args.length === 1) { console.log(c.roots.join("\n")); return; }
      if (args.length !== 2 || !arg || (op !== "add" && op !== "remove")) throw new Error(await help());
      const root = op === "add" ? directory(arg) : path.resolve(arg);
      const paths = [root];
      if (op === "remove" && existsSync(root)) paths.push(realpathSync.native(root));
      const same = (r: string) => paths.some(p => inside(p, r) && inside(r, p));
      if (op === "remove") c.roots = c.roots.filter(r => !same(r));
      else if (!c.roots.some(same)) c.roots.push(root);
      saveConfig(dir, c);
    } finally { release(); }
    return;
  }
  if (cmd === "finish-mcp") {
    const { serveFinish } = await import("./finish.ts");
    await serveFinish(args[0]); return;
  }
  if (args.length) throw new Error(await help());
  if (cmd === "install-service" || cmd === "uninstall-service") {
    const { configureService } = await import("./service.ts");
    configureService(cmd === "install-service");
    console.log(cmd === "install-service" ? "已设置登录自启" : "已移除登录自启");
    return;
  }
  if (cmd === "status") {
    const { brainStatus } = await import("./brain.ts");
    let c;
    try { c = loadConfig(dir); }
    catch (error) { if (!(error instanceof Unpaired)) throw error; }
    let running = false;
    try { lock(dir, "run")(); } catch { running = true; }
    const status = readNodeStatus(dir);
    const upgrade = c?.token ? status?.upgrade : undefined;
    const failure = c?.token ? status?.failure : undefined;
    const state = running || upgrade || failure ? status?.state ?? "正在启动" : c?.token ? "已停止" : "未配对";
    console.log(JSON.stringify({ nodeId: c?.nodeId, name: c?.name, server: c?.server, roots: c?.roots ?? [],
      state, upgrade, failure, brain: brainStatus(dir) }, null, 2)); return;
  }
  if (cmd !== "run") throw new Error(await help());
  const { runNode } = await import("./connection.ts");
  const { loadBrain, superviseBrain } = await import("./brain.ts");
  const controller = new AbortController();
  let brainWork: Promise<void> | undefined;
  let runtime: ReturnType<typeof runNode> | undefined;
  const stop = () => { controller.abort(); void runtime?.stop().catch(() => {}); };
  const detachDesktop = process.platform === "win32" && process.env.ALTER_DESKTOP_HELPER === "1"
    ? (await import("./desktop-control.ts")).watchDesktopStop(dir, stop) : undefined;
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  if (detachDesktop && process.env.ALTER_DESKTOP_FOREGROUND === "1") {
    if (process.connected) process.once("disconnect", stop);
    else stop();
  }
  try {
    await initializeLoginPath();
    const prefix = process.env.ALTER_NODE_PATH_PREFIX;
    process.env.PATH = prependSearchPath(path.join(dir, "tools", "bin"));
    if (prefix) process.env.PATH = prependSearchPath(prefix);
    const bash = process.env.ALTER_BASH_PATH;
    if (process.platform === "win32" && bash && path.isAbsolute(bash)) {
      // Prefer user installations, with bundled Git and Unix tools on clean systems.
      process.env.PATH = [process.env.PATH, path.resolve(path.dirname(bash), "../../cmd"), path.dirname(bash)].join(path.delimiter);
      process.env.CLAUDE_CODE_GIT_BASH_PATH ??= bash;
    }
    loadRunConfig(dir);
    const brain = loadBrain(dir);
    const ready = Promise.withResolvers<void>();
    if (brain) {
      brainWork = superviseBrain(dir, brain, controller, ready.resolve);
      void brainWork.catch(() => {});
      controller.signal.addEventListener("abort", () => { void runtime?.stop().catch(() => {}); }, { once: true });
    }
    const ghVersion = await detectGh(process.env, controller.signal);
    if (brainWork) await Promise.race([ready.promise, brainWork]);
    if (controller.signal.aborted) return;
    runtime = runNode(dir, undefined, { ghVersion });
    await (brainWork ? Promise.race([runtime.done, brainWork]) : runtime.done);
  } catch (error) {
    if (!(error instanceof Unpaired)) throw error;
    console.log("未配对");
  } finally {
    stop();
    try { await Promise.allSettled([runtime?.done, brainWork]); }
    finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); process.off("disconnect", stop); detachDesktop?.(); }
  }
}

main(process.argv.slice(2)).catch(async err => {
  console.error(err instanceof SyntaxError ? "配置文件格式无效" : err instanceof Error ? err.message : "节点运行失败");
  // Exit cleanly on rejection so a keepalive service manager stops restarting a node that cannot reconnect.
  const { PairingRejected } = await import("./connection.ts");
  const { ProtocolVersionError } = await import("./protocol.ts");
  process.exitCode = err instanceof PairingRejected || err instanceof ProtocolVersionError ? 0 : 1;
});
