import { execFileSync, fork } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { brainPythonPath } from "@alter/node/python";
import { fakeGateway, say } from "@alter/core/test/fixtures/gateway";

function readModelConfig(dir) {
  let source;
  try { source = readFileSync(join(dir, "model.env"), "utf8"); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  const values = parseEnv(source);
  const keys = ["ALTER_LLM_BASE_URL", "ALTER_LLM_API_KEY", "ALTER_MAIN_MODEL", "ALTER_TASK_MODEL"];
  for (const key of keys) if (!values[key]?.trim()) throw new Error(`本地测试配置 model.env 缺少 ${key}`);
  return Object.fromEntries(keys.map(key => [key, values[key]]));
}

export async function startDesktopTest(dir) {
  const models = readModelConfig(dir);
  const web = resolve(import.meta.dirname, "../web");
  const vite = createRequire(join(web, "package.json")).resolve("vite/package.json");
  execFileSync(process.execPath, [join(dirname(vite), "bin/vite.js"), "build"], { cwd: web, stdio: "inherit" });

  const mock = models ? undefined : await fakeGateway((_body, res) => say(res, "这是 Alter 本地开发环境的模拟回复。"));
  const password = String(randomInt(10_000_000, 100_000_000));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(ALTER_|FEISHU_|LARK_|MAIL_|IMAP_|SMTP_|NODE_OPTIONS$|NODE_USE_ENV_PROXY$)/i.test(name)));
  const brain = fork(resolve(import.meta.dirname, "../brain/src/main.ts"), {
    cwd: dir,
    execArgv: [],
    env: { ...env, ALTER_RUNTIME: "development", ALTER_DATA_DIR: join(dir, "brain"),
      ALTER_WEB_HOST: "127.0.0.1", ALTER_WEB_PORT: "0", ALTER_WEB_PASSWORD: password,
      ALTER_PYTHON_PATH: brainPythonPath(dir, env),
      ALTER_BASH_PATH: resolve(import.meta.dirname, "dist/portable-git/usr/bin/bash.exe"), ALTER_HEARTBEAT: "off", ALTER_BROWSER: "node",
      ...(models ?? { ALTER_LLM_BASE_URL: mock.baseUrl, ALTER_LLM_API_KEY: "offline-key",
        ALTER_MAIN_MODEL: "test/local", ALTER_TASK_MODEL: "test/local" }) },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  const exited = once(brain, "exit").catch(() => {});
  async function close() {
    if (brain.connected) brain.disconnect();
    const force = setTimeout(() => brain.kill(), 10_000).unref();
    try { await exited; }
    finally {
      clearTimeout(force);
      await mock?.close();
    }
  }
  try {
    const [address] = await Promise.race([
      once(brain, "message", { signal: AbortSignal.timeout(30_000) }),
      exited.then(() => { throw new Error("本地测试 Brain 启动失败"); }),
    ]);
    return { origin: `http://127.0.0.1:${address.port}`, password, close };
  } catch (error) {
    await close();
    throw error;
  }
}
