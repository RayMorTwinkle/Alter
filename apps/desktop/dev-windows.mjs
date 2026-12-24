import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { prepareWindowsTools } from "./windows-tools.mjs";
import { lock } from "@alter/node/config";
import { officialHub } from "./src/hub.ts";

if (process.platform !== "win32") throw new Error("Windows 开发命令仅支持 Windows");
const { values } = parseArgs({ options: { server: { type: "string" }, "test-account": { type: "boolean" } } });
const testAccount = values["test-account"];
if (testAccount && values.server) throw new Error("--test-account 使用本机测试 Brain，请单独使用这个参数");
const server = URL.parse(testAccount ? officialHub : values.server ?? process.env.ALTER_DESKTOP_SERVER ?? officialHub);
const loopback = server && (["localhost", "[::1]"].includes(server.hostname) || /^127(?:\.\d+){3}$/.test(server.hostname));
if (!server || server.username || server.password || server.pathname !== "/" || server.search || server.hash ||
    (server.protocol !== "https:" && !(loopback && server.protocol === "http:"))) {
  throw new Error("网关地址应为 HTTPS，或本机的 HTTP 地址，例如 --server http://127.0.0.1:4390");
}

const desktop = import.meta.dirname;
const profiles = resolve(desktop, "../../data/desktop-dev");
const id = testAccount ? "local-test" : createHash("sha256").update(server.origin).digest("hex").slice(0, 12);
const dir = join(profiles, id);
const workspace = join(dir, "workspace");
mkdirSync(workspace, { recursive: true });
try { writeFileSync(join(dir, "desktop-roots.json"), JSON.stringify([workspace]), { flag: "wx" }); }
catch (error) { if (error.code !== "EEXIST") throw error; }

execFileSync(process.execPath, [join(desktop, "build.mjs")], { cwd: desktop, stdio: "inherit" });
await prepareWindowsTools(join(desktop, "dist"));
const electron = createRequire(import.meta.url)("electron");
const release = testAccount ? lock(dir, "desktop-test") : undefined;
let test;
try {
  if (testAccount) test = await (await import("./dev-test.mjs")).startDesktopTest(dir);
  const origin = test?.origin ?? server.origin;
  const env = { ...process.env, ALTER_NODE_HOME: dir, ALTER_DESKTOP_LABEL: "org.alter.node.devwin-" + id,
    ALTER_DESKTOP_SERVER: origin, ALTER_DESKTOP_DEV_MODE: "1", ALTER_DESKTOP_UPDATES: "off",
    ALTER_DESKTOP_NAME: "Windows 开发版" };
  for (const key of ["ELECTRON_RUN_AS_NODE", "ALTER_DESKTOP_DEV_LOGIN", "ALTER_DESKTOP_DEV_REMOTE",
    "ALTER_DESKTOP_LOCAL_TEST_PASSWORD", "ALTER_DESKTOP_PI", "ALTER_NODE_CLOUD"]) delete env[key];
  if (test) env.ALTER_DESKTOP_LOCAL_TEST_PASSWORD = test.password;

  console.log(test ? "正在打开已登录的 Alter 开发版。关闭窗口或按 Ctrl+C 退出。"
    : `正在打开 Alter 开发版，连接 ${origin}。关闭窗口或按 Ctrl+C 退出。`);
  const app = spawn(electron, [desktop], { cwd: desktop, env, stdio: ["inherit", "inherit", "inherit", "ipc"] });
  let timer;
  const stop = () => {
    if (!app.connected || timer) return;
    app.send("quit-development", () => {});
    timer = setTimeout(() => app.kill(), 30_000).unref();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const [code] = await once(app, "exit");
    process.exitCode = code ?? (timer ? 0 : 1);
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
} finally {
  try { await test?.close(); } finally { release?.(); }
}
