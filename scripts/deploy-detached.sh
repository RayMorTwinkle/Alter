#!/bin/bash
set -eu
set -o pipefail
umask 077

if [[ ${ALTER_ROLE:-} == user || ( -n ${ALTER_USER_ID:-} && ${ALTER_ROLE:-} != admin ) ]]; then
  printf '%s\n' '只有管理员实例可部署。' >&2
  exit 1
fi

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
domain="gui/$UID"
label=top.raymor.alter-deploy
target=${ALTER_DEPLOY_TARGET:-local}
case $target in
  local) script=deploy.sh ;;
  sm) script=deploy-sm.sh; label=top.raymor.alter-deploy-sm ;;
  *) printf '%s\n' 'ALTER_DEPLOY_TARGET 必须是 local 或 sm。' >&2; exit 2 ;;
esac
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT

# macOS privacy controls block /bin/bash under launchd from ~/Documents, but children inherit the launched
# program's access. Start through the Node that runs the Brain, which already has it.
runtime=$(/usr/bin/plutil -extract ProgramArguments.0 raw -- "$HOME/Library/LaunchAgents/top.raymor.alter.plist" 2>/dev/null) ||
  runtime=$(command -v node)

# submit keeps failed jobs alive. Use a one-shot agent and unload it after the result is written.
log_dir="$HOME/Library/Logs/Alter"
mkdir -p -- "$log_dir"
node --input-type=module - "$label" "$domain" "$repo" "$runtime" "$script" "$target" "$log_dir" <<'JS' | /usr/bin/plutil -convert xml1 -o "$temp/deploy.plist" -- -
const [, , label, domain, repo, runtime, script, target, logDir] = process.argv;
const run = 'const { spawnSync } = require("node:child_process"); const [script, target] = process.argv.slice(1);' +
  'const { status } = spawnSync("/bin/bash", [script], { stdio: "inherit" });' +
  'spawnSync("/bin/launchctl", ["bootout", target]); process.exit(status ?? 1);';
console.log(JSON.stringify({
  Label: label, RunAtLoad: true, LaunchOnlyOnce: true, WorkingDirectory: repo,
  ProgramArguments: [runtime, "-e", run, `${repo}/scripts/${script}`, `${domain}/${label}`],
  ...(target === "sm" && { StandardOutPath: `${logDir}/deploy-sm.log`, StandardErrorPath: `${logDir}/deploy-sm.log` }),
  EnvironmentVariables: {
    PATH: process.env.PATH, ALTER_GATEWAY_PORT: process.env.ALTER_GATEWAY_PORT || "4300",
    ALTER_DATA_DIR: process.env.ALTER_DATA_DIR || "data",
    ...(target === "sm" && process.env.SSH_AUTH_SOCK && { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK }),
  },
}));
JS

/bin/launchctl bootstrap "$domain" "$temp/deploy.plist"
printf '%s\n' '部署已交给独立的 launchd 任务。'
