// Bundles the Electron main and preload scripts, plus the single-file node the helper runs.
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "dist");
for (const name of ["main", "preload"]) {
  await build({
    input: join(here, "src", name + ".ts"),
    platform: "node",
    external: ["electron"],
    output: { file: join(dist, name + ".cjs"), format: "cjs", codeSplitting: false },
    logLevel: "warn",
  });
}
execFileSync(process.execPath, [join(here, "../node/build.mjs"), dist], { stdio: "inherit" });
