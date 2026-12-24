#!/bin/bash
set -eu
set -o pipefail
umask 077

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
domain="gui/$UID"
label=top.raymor.alter-deploy-sm
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT

runtime=$(command -v node)

# submit keeps failed jobs alive. Use a one-shot agent and unload it after the result is written.
log_dir="$HOME/Library/Logs/Alter"
mkdir -p -- "$log_dir"
node --input-type=module - "$label" "$domain" "$repo" "$runtime" "$log_dir" <<'JS' | /usr/bin/plutil -convert xml1 -o "$temp/deploy.plist" -- -
const [, , label, domain, repo, runtime, logDir] = process.argv;
const run = 'const { spawnSync } = require("node:child_process"); const [script, target] = process.argv.slice(1);' +
  'const { status } = spawnSync("/bin/bash", [script], { stdio: "inherit" });' +
  'spawnSync("/bin/launchctl", ["bootout", target]); process.exit(status ?? 1);';
console.log(JSON.stringify({
  Label: label, RunAtLoad: true, LaunchOnlyOnce: true, WorkingDirectory: repo,
  ProgramArguments: [runtime, "-e", run, `${repo}/scripts/deploy-sm.sh`, `${domain}/${label}`],
  StandardOutPath: `${logDir}/deploy-sm.log`, StandardErrorPath: `${logDir}/deploy-sm.log`,
  EnvironmentVariables: {
    PATH: process.env.PATH,
    ...(process.env.SSH_AUTH_SOCK && { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK }),
  },
}));
JS

/bin/launchctl bootstrap "$domain" "$temp/deploy.plist"
printf '%s\n' '部署已交给独立的 launchd 任务。'
