import { execFile } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { delimiter, isAbsolute } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
let ready: Promise<void> | undefined;

export function prependSearchPath(dir: string, searchPath = process.env.PATH ?? "") {
  return [...new Set([dir, ...searchPath.split(delimiter)].filter(isAbsolute))].join(delimiter);
}

export function initializeLoginPath() {
  if (process.platform !== "darwin") return Promise.resolve();
  return ready ??= (async () => {
    try {
      const shell = process.env.SHELL || userInfo().shell || "/bin/zsh";
      if (!isAbsolute(shell)) return;
      const { stdout } = await exec(shell, ["-ilc", "printf '\\0%s\\0' \"$PATH\""], {
        cwd: homedir(), timeout: 3000, killSignal: "SIGKILL", maxBuffer: 128 * 1024,
      });
      // Startup scripts can print banners. Read only the NUL-delimited PATH.
      const parts = stdout.split("\0");
      const path = parts.length >= 3 ? parts.at(-2) : undefined;
      if (path) process.env.PATH = path;
    } catch { /* Keep the inherited PATH when the login shell is unavailable. */ }
  })();
}
