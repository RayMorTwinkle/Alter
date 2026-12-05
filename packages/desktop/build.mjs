// Bundles the Electron scripts and stages the helper and npm runtime.
import { execFileSync } from "node:child_process";
import { cpSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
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
const npmSource = dirname(createRequire(import.meta.url).resolve("npm/package.json"));
const npmDist = join(dist, "npm");
rmSync(npmDist, { recursive: true, force: true });
cpSync(npmSource, npmDist, { recursive: true, verbatimSymlinks: true });
