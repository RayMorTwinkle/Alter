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
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT

# submit keeps failed jobs alive. Use a one-shot agent and unload it after the result is written.
node --input-type=module - "$label" "$domain" "$repo" <<'JS' | /usr/bin/plutil -convert xml1 -o "$temp/deploy.plist" -- -
const [, , label, domain, repo] = process.argv;
console.log(JSON.stringify({
  Label: label, RunAtLoad: true, LaunchOnlyOnce: true, WorkingDirectory: repo,
  ProgramArguments: ["/bin/bash", "-c", '/bin/bash "$1"; result=$?; /bin/launchctl bootout "$2"; exit "$result"',
    label, `${repo}/scripts/deploy.sh`, `${domain}/${label}`],
  EnvironmentVariables: {
    PATH: process.env.PATH, ALTER_GATEWAY_PORT: process.env.ALTER_GATEWAY_PORT || "4300",
    ALTER_DATA_DIR: process.env.ALTER_DATA_DIR || "data",
  },
}));
JS

/bin/launchctl bootstrap "$domain" "$temp/deploy.plist"
printf '%s\n' '部署已交给独立的 launchd 任务。'
