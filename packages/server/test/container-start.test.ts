import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("restarts a crashed Brain and gracefully stops both children on SIGTERM", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-supervisor-"));
  const gateway = join(dir, "gateway.mjs");
  const brain = join(dir, "brain.mjs");
  const supervisor = new URL("../../../scripts/container-start.mjs", import.meta.url).href;
  const fixture = `
    import { basename } from "node:path";
    import { existsSync, writeFileSync } from "node:fs";
    const name = basename(import.meta.filename, ".mjs");
    const mark = import.meta.filename + ".first-start";
    if (name === "brain" && !existsSync(mark)) {
      writeFileSync(mark, "");
      process.exit(73);
    }
    process.on("SIGTERM", () => {
      console.log(name + " stopped");
      process.exit(0);
    });
    console.log(name + " ready");
    setInterval(() => {}, 1000);
  `;
  await Promise.all([writeFile(gateway, fixture), writeFile(brain, fixture)]);
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    `import { supervise } from ${JSON.stringify(supervisor)}; supervise(${JSON.stringify({ gateway, brain })});`]);
  let out = "";
  child.stdout.on("data", chunk => { out += chunk; });
  child.stderr.on("data", chunk => { out += chunk; });
  const closed = once(child, "close");
  try {
    await expect.poll(() => out, { timeout: 4000 }).toContain("brain ready");
    expect(out).toContain("brain exited (73), restarting in 500ms");
    expect(out.match(/gateway ready/g)).toHaveLength(1);
    child.kill("SIGTERM");
    await expect(closed).resolves.toEqual([0, null]);
    expect(out).toContain("brain stopped");
    expect(out).toContain("gateway stopped");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 7000);
