import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { killTree } from "../../node/src/spawn.ts";
import type { Helper } from "./helper.ts";

export function createDevHelper(dir: string) {
  let running: { child: ChildProcess; exited: Promise<unknown> } | undefined;
  let pending = Promise.resolve();
  function serialize(work: () => Promise<void>) {
    const result = pending.then(work);
    pending = result.catch(() => {});
    return result;
  }

  async function stop() {
    if (!running) return;
    const { child, exited } = running;
    if (child.connected) child.disconnect();
    const force = setTimeout(() => {
      void killTree(child).catch(error => { console.error("停止开发节点失败", error); child.kill(); });
    }, 20_000).unref();
    try { await exited; } finally { clearTimeout(force); }
  }

  return {
    stop: () => serialize(stop),
    start: (helper: Helper, restart: boolean) => serialize(async () => {
      if (restart) await stop();
      if (running) return;
      const child = spawn(helper.program, [helper.script, "run"], { cwd: dir, windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ALTER_NODE_HOME: dir, ALTER_DESKTOP_HELPER: "1", ALTER_DESKTOP_FOREGROUND: "1",
          ALTER_NODE_PATH_PREFIX: helper.pathPrefix, ALTER_DESKTOP_PI: helper.piEntry },
        stdio: ["ignore", "inherit", "inherit", "ipc"] });
      const exited = once(child, "exit").catch(() => {}).finally(() => {
        if (running?.child === child) running = undefined;
      });
      running = { child, exited };
      await once(child, "spawn");
    }),
  };
}
