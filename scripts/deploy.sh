#!/bin/bash
set -u
umask 077

log() {
  local line
  line="$(date -u +'%Y-%m-%dT%H:%M:%SZ') $*"
  printf '%s\n' "$line"
  log_tail+="$line"$'\n'
}

step() {
  local label=$1 rc
  shift
  log "$label"
  # Output goes to the private deploy.log (umask 077), not into the result sent to the main session.
  "$@" </dev/null && return 0
  rc=$?
  log "$label 失败（退出码 ${rc}），完整输出见 $HOME/Library/Logs/Alter/deploy.log"
  return "$rc"
}

http_status() {
  local status
  if status=$(curl -q --noproxy '*' --silent --output /dev/null --max-time 2 --write-out '%{http_code}' "http://127.0.0.1:$1/" 2>/dev/null); then
    printf '%s\n' "$status"
  else
    printf '%s\n' 000
  fi
}

healthy() {
  local attempt brain gateway
  for ((attempt = 1; attempt <= 15; attempt++)); do
    brain=$(http_status 4317)
    gateway=$(http_status "$gateway_port")
    log "健康检查 $attempt/15：Brain ${brain}，网关 $gateway"
    if [[ $brain == 200 && $gateway == 200 ]]; then return 0; fi
    if ((attempt < 15)); then sleep 2; fi
  done
  return 1
}

apply_checkout() {
  step '离线安装依赖' env CI=true pnpm install --offline --frozen-lockfile ||
    step '联网安装依赖' env CI=true pnpm install --frozen-lockfile || return 1
  step '构建 Web' pnpm -C packages/web build || return 1
  local restarted=0
  step '重启 Brain' /bin/launchctl kickstart -k "gui/$UID/top.raymor.alter" || restarted=1
  step '重启网关' /bin/launchctl kickstart -k "gui/$UID/top.raymor.alter-gateway" || restarted=1
  ((restarted == 0)) && healthy
}

publish_result() {
  local status=$1 after
  after=$(git rev-parse --verify HEAD 2>/dev/null) || return 1
  log "结果 ${status}，部署前 ${before}，当前 $after"
  if ! DEPLOY_LOG_TAIL="$log_tail" node --input-type=module - "$result_dir" "$status" "$before" "$after" >/dev/null 2>&1 <<'JS'
import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , dir, status, before, after] = process.argv;
const id = randomUUID();
const logTail = process.env.DEPLOY_LOG_TAIL.trimEnd().split("\n").slice(-20).join("\n");
const temp = join(dir, `.${id}.tmp`);
try {
  writeFileSync(temp, JSON.stringify({ id, status, before, after, logTail }) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(temp, join(dir, "last.json"));
} finally {
  rmSync(temp, { force: true });
}
JS
  then
    log '无法写入部署结果'
    return 1
  fi
}

rollback() {
  trap 'exit 1' HUP INT TERM
  log "恢复部署前提交 $before"
  if step '恢复工作区' git reset --hard "$before" && apply_checkout; then
    publish_result rolled_back
  else
    publish_result rollback_failed
  fi
  return 1
}

deploy() {
  if [[ ${ALTER_ROLE:-} == user || ( -n ${ALTER_USER_ID:-} && ${ALTER_ROLE:-} != admin ) ]]; then
    printf '%s\n' '只有管理员实例可部署。' >&2
    return 1
  fi
  cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." || return 1
  command -v node >/dev/null || return 1
  result_dir=${ALTER_DATA_DIR:-data}/deploy
  local log_dir="$HOME/Library/Logs/Alter" checkout candidate fetched
  mkdir -p -- "$result_dir" "$log_dir" || return 1
  lock="$log_dir/deploy.lock"
  if ! /usr/bin/shlock -f "$lock" -p "$$"; then
    printf '%s\n' '已有部署正在运行，或无法取得部署锁。' >&2
    return 1
  fi
  trap 'rm -f -- "$lock"' EXIT
  trap 'exit 1' HUP INT TERM
  exec >>"$log_dir/deploy.log" 2>&1 || return 1

  log_tail=''
  before=$(git rev-parse --verify HEAD 2>/dev/null) || { log '无法读取当前提交'; return 1; }
  gateway_port=${ALTER_GATEWAY_PORT:-4300}
  if [[ $(git symbolic-ref --quiet --short HEAD 2>/dev/null) != main ]] ||
     ! checkout=$(git status --porcelain --untracked-files=normal 2>/dev/null) || [[ -n $checkout ]]; then
    log '部署需要干净的 main 工作区'
    publish_result rejected
    return 1
  fi
  if [[ ! $gateway_port =~ ^[0-9]{1,5}$ ]] || ((10#$gateway_port < 1 || 10#$gateway_port > 65535 || 10#$gateway_port == 4317)); then
    log '网关健康检查端口无效'
    publish_result rejected
    return 1
  fi

  log "开始部署 $before"
  trap 'rollback; exit 1' HUP INT TERM
  if step '快进拉取 origin/main' env GIT_TERMINAL_PROMPT=0 git pull --ff-only origin main &&
     candidate=$(git rev-parse --verify HEAD 2>/dev/null) && fetched=$(git rev-parse --verify FETCH_HEAD 2>/dev/null) &&
     [[ $candidate == "$fetched" ]]; then
    log "待部署提交 $candidate"
    if apply_checkout; then
      trap 'exit 1' HUP INT TERM
      publish_result success
      return $?
    fi
  else
    log '未能将工作区快进至 origin/main'
  fi

  rollback
}

deploy
