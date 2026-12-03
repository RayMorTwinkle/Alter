import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const exec = promisify(execFile);

it.skipIf(process.platform !== "darwin")("loads a noisy macOS login shell once and passes PATH and HOME to descendants", async ({ onTestFinished }) => {
  const home = await mkdtemp(join(tmpdir(), "alter-login-path-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "custom bin");
  const shell = join(home, "fixture-shell");
  await writeFile(shell, "#!/bin/sh\n[ \"$1\" = '-ilc' ] || exit 1\nprintf 'banner\\n'\nexport PATH=\"$TEST_LOGIN_PATH\"\neval \"$2\"\n", { mode: 0o700 });
  const source = fileURLToPath(new URL("../src/login-path.ts", import.meta.url));
  const { stdout } = await exec(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import { initializeLoginPath } from ${JSON.stringify(source)};
    import { execFileSync } from "node:child_process";
    await initializeLoginPath();
    process.env.TEST_LOGIN_PATH = "/different-path";
    await initializeLoginPath();
    process.stdout.write(execFileSync(process.execPath, ["-p", "JSON.stringify([process.env.PATH, process.env.HOME])"]));
  `], { env: { HOME: home, SHELL: shell, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TEST_LOGIN_PATH: bin + ":/usr/bin:/bin" } });
  expect(JSON.parse(stdout)).toEqual([bin + ":/usr/bin:/bin", home]);
});
