import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { access, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const restartEnv = ["ALTER_DESKTOP_SERVER", "ALTER_DESKTOP_LABEL", "ALTER_NODE_HOME"] as const;
const cancelled = "已取消管理员授权，旧版本已保留";

type InstallScript = {
  pid: number; uid: number; current: string; next: string; backup: string; marker: string; log: string;
  errorFile: string; elevated: boolean; requirement: string; version: string; env: NodeJS.ProcessEnv;
  commands?: { open?: string; move?: string; ditto?: string; codesign?: string; plutil?: string };
};

export function installScript(input: InstallScript) {
  const { pid, uid, current, next, backup, marker, log, errorFile, elevated, requirement, version, env, commands } = input;
  const move = quote(commands?.move ?? "/bin/mv"), ditto = quote(commands?.ditto ?? "/usr/bin/ditto");
  const codesign = quote(commands?.codesign ?? "/usr/bin/codesign"), plutil = quote(commands?.plutil ?? "/usr/bin/plutil");
  const open = quote(commands?.open ?? "/usr/bin/open");
  const args = restartEnv.flatMap(key => env[key] === undefined ? [] : ["--env", quote(`${key}=${env[key]}`)]).join(" ");

  // The elevated shell runs fixed commands. The cache marker is created with the original user's privileges.
  const replace = `/bin/sh -c ${quote(`
pid=${pid}
current=${quote(current)}
backup=${quote(backup)}
${elevated ? `/usr/bin/sudo -u ${quote(`#${uid}`)} -- ` : ""}/usr/bin/touch ${quote(marker)} || exit 1
elapsed=0
while kill -0 "$pid" 2>/dev/null; do
  if [ "$elapsed" -ge 30 ]; then
    echo '等待 Alter 退出超时，旧版本已保留' >&2
    exit 1
  fi
  /bin/sleep 1
  elapsed=$((elapsed + 1))
done

# Stage on the destination volume before renaming the running bundle.
stage=$(/usr/bin/mktemp -d ${quote(join(dirname(current), ".alter-update.XXXXXXXX"))}) || exit 1
trap '/bin/rm -rf "$stage"' EXIT
${ditto} ${quote(next)} "$stage/Alter.app" || exit 1
${codesign} --verify --deep --strict "$stage/Alter.app" || exit 1
${codesign} --verify -R ${quote("=" + requirement)} "$stage/Alter.app" || exit 1
staged_version=$(${plutil} -extract CFBundleShortVersionString raw -expect string -o - "$stage/Alter.app/Contents/Info.plist") || exit 1
[ "$staged_version" = ${quote(version)} ] || exit 1
if [ -e "$backup" ] || [ -L "$backup" ]; then exit 1; fi
${move} -f "$current" "$backup" || exit 1
if [ -e "$current" ] || [ -L "$current" ] || ! ${move} -f "$stage/Alter.app" "$current"; then
  echo '安装新版本失败，正在恢复旧版本' >&2
  if [ -e "$current" ] || [ -L "$current" ] || ! ${move} -f "$backup" "$current"; then
    echo "恢复失败，旧版本位于 $backup" >&2
    exit 2
  fi
  exit 1
fi
/bin/rm -rf "$backup" || echo "无法删除旧版本 $backup" >&2
`)}`;

  const authorized = `/usr/bin/osascript -e 'on run argv
  try
    return do shell script (item 1 of argv) with administrator privileges
  on error messageText number errorNumber
    if errorNumber is -128 then return "cancelled"
    error messageText number errorNumber
  end try
end run' ${quote(replace)}`;

  return `#!/bin/sh
exec >>${quote(log)} 2>&1
trap '/bin/rm -f "$0" "$marker"' EXIT
marker=${quote(marker)}
target=${quote(current)}
echo "$(/bin/date) 安装 Alter ${version}"
${elevated ? `result=$(${authorized})
result_code=$?
if [ "$result" = cancelled ]; then
  echo ${quote(cancelled)}
  exit 20
fi
if [ -n "$result" ]; then printf '%s\\n' "$result"; fi` : `${replace}
result_code=$?`}
if [ "$result_code" -ne 0 ]; then
  echo '替换 Alter 失败，请查看更新日志'
  if [ -f "$marker" ]; then
    printf '%s\\n' '替换 Alter 失败，请查看更新日志' >${quote(errorFile)}
    if ! kill -0 ${pid} 2>/dev/null && [ -d "$target" ]; then
      ${open} ${args} -n -a "$target"
    fi
  fi
  exit 1
fi
if ! ${open} ${args} -n -a "$target"; then
  printf '%s\\n' '更新已安装，但无法重新打开 Alter，请手动打开' >${quote(errorFile)}
  exit 1
fi
`;
}

export async function requiresElevation(bundle: string, uid: number) {
  const writable = await access(dirname(bundle), constants.W_OK | constants.X_OK).then(() => true, () => false);
  return !writable || (await stat(bundle)).uid !== uid;
}

export async function startReplacement(next: string, current: string,
    options: { cache: string; errorFile: string; requirement: string; version: string }) {
  current = await realpath(current);
  const uid = process.getuid!(), id = randomUUID();
  const elevated = await requiresElevation(current, uid);
  const script = join(dirname(dirname(next)), `install-${id}.sh`), marker = script + ".ready";
  const backup = join(dirname(current), `.${basename(current)}.old-${Date.now()}-${id}`);
  const log = join(options.cache, "update.log");
  await rm(options.errorFile, { force: true });
  await writeFile(script, installScript({ ...options, current, next, backup, marker, log, elevated,
    uid, pid: process.pid, env: process.env }), { flag: "wx", mode: 0o700 });
  const child = spawn("/bin/sh", [script], { detached: true, stdio: "ignore", cwd: options.cache });
  child.unref();
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setInterval(() => {
        if (existsSync(marker)) { clearInterval(timer); resolve(); }
      }, 100);
      child.once("error", error => { clearInterval(timer); reject(error); });
      child.once("exit", code => {
        clearInterval(timer);
        reject(new Error(code === 20 ? cancelled : "无法启动更新安装，请查看更新日志"));
      });
    });
  } catch (error) {
    await rm(script, { force: true });
    throw error;
  }
}
