import { fork } from "node:child_process";

export function supervise(entries) {
  let stopping = false;
  function stopChild(slot) {
    if (!slot.child || slot.force) return;
    slot.child.kill("SIGTERM");
    slot.force = setTimeout(() => slot.child?.kill("SIGKILL"), 20_000).unref();
  }
  function launch(slot) {
    const started = Date.now();
    const env = { ...process.env };
    if (slot.name !== "gateway") {
      for (const key of Object.keys(env)) if (/^ALTER_(ASR|TTS)_/.test(key)) delete env[key];
      delete env.ALTER_TURN_KEY_ID;
      delete env.ALTER_TURN_API_TOKEN;
    }
    const child = fork(slot.entry, [], { env, execArgv: [], stdio: ["ignore", "inherit", "inherit", "ipc"] });
    slot.child = child;
    child.on("error", error => console.error(slot.name, error.message));
    child.on("message", message => {
      if (!stopping && slot.name === "brain" && message?.type === "restart") {
        slot.restart = true;
        stopChild(slot);
      }
    });
    child.once("close", (code, signal) => {
      clearTimeout(slot.force);
      slot.force = slot.child = undefined;
      if (stopping) return;
      if (Date.now() - started >= 60_000 || slot.restart) slot.failures = 0;
      const wait = slot.restart ? 0 : Math.min(30_000, 500 * 2 ** Math.min(slot.failures++, 6));
      slot.restart = false;
      console.warn(`${slot.name} exited (${code ?? signal}), restarting in ${wait}ms`);
      slot.timer = setTimeout(() => launch(slot), wait);
    });
  }
  const slots = Object.entries(entries).map(([name, entry]) => ({ name, entry, failures: 0 }));
  function stop() {
    stopping = true;
    for (const slot of slots) {
      clearTimeout(slot.timer);
      stopChild(slot);
    }
  }
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  for (const slot of slots) launch(slot);
}

if (import.meta.main) supervise({
  gateway: "./packages/gateway/src/main.ts",
  brain: "./packages/server/src/main.ts",
});
