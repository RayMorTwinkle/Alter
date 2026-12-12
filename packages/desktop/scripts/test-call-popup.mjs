import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import electron from "electron";
import { build } from "rolldown";

const dir = mkdtempSync(join(tmpdir(), "alter-popup-"));
try {
  await build({
    input: ["test/call-popup.electron.ts", "src/preload.ts"],
    platform: "node", external: ["electron"],
    output: { dir, format: "cjs", entryFileNames: "[name].cjs" },
  });
  const child = spawn(electron, [join(dir, "call-popup.electron.cjs"), "--user-data-dir=" + dir],
    { stdio: "inherit", timeout: 60000 });
  const [code] = await once(child, "exit");
  process.exitCode = code ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
