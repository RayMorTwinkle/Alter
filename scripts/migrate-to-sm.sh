#!/bin/bash
set -euo pipefail
umask 077

if (($# > 1)) || [[ ${1:-} != "" && ${1:-} != --dry-run ]]; then
  printf '%s\n' '用法：scripts/migrate-to-sm.sh [--dry-run]' >&2
  exit 2
fi
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
cd -- "$repo"
source_dir=${ALTER_DATA_DIR:-"$repo/data"}
[[ $source_dir == /* ]] || source_dir="$repo/$source_dir"
if [[ ${1:-} == --dry-run ]]; then
  printf '%s\n' \
    "将停止并禁用本机 top.raymor.alter-gateway 和 top.raymor.alter（登录后不再自启），节点继续运行。" \
    "将从 $source_dir 为 SQLite 创建一致快照，再同步到 SM:app-configs/alter/data/。" \
    '将跳过环境文件和 SQLite WAL/SHM 文件。SM Brain 需要处于停止状态。'
  exit 0
fi
[[ -d $source_dir && -f $source_dir/main.sqlite ]] || { printf '找不到 Brain 数据库：%s/main.sqlite\n' "$source_dir" >&2; exit 1; }
source_dir=$(cd -- "$source_dir" && pwd -P)

# This check also runs inside the remote rsync while holding the deployment lock.
remote_check=$(cat <<'SH'
set -eu
project="$HOME/app-configs/alter"
cd "$project"
running=$(docker ps -q --filter label=com.serverx.project=alter --filter label=com.docker.compose.service=brain)
if [ -n "$running" ]; then
  printf '%s\n' '请先停止 SM 上的 Brain。' >&2
  exit 1
fi
if [ -d data ]; then
  sidecar=$(find data \( -name .env\* -prune \) -o \( -name '*.sqlite-wal' -o -name '*.sqlite-shm' -o -name '*.sqlite3-wal' -o -name '*.sqlite3-shm' \) -print -quit)
  if [ -n "$sidecar" ]; then
    printf '%s\n' 'SM 目标包含旧的 SQLite WAL/SHM，请先备份并清理目标目录。' >&2
    exit 1
  fi
fi
SH
)
ssh -o BatchMode=yes SM 'sh -s' <<<"$remote_check"
stage=$(mktemp -d /tmp/alter-migrate.XXXXXX)
receiver=
cleanup() {
  if [[ -n $receiver ]]; then
    ssh -o BatchMode=yes SM "rm -f -- '$receiver'" </dev/null ||
      printf 'SM 上的临时迁移脚本清理失败：%s\n' "$receiver" >&2
  fi
  rm -rf -- "$stage"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
mkdir "$stage/data"

domain="gui/$(id -u)"
launchctl print "$domain" >/dev/null
pids=()
for label in top.raymor.alter-gateway top.raymor.alter; do
  if job=$(launchctl print "$domain/$label" 2>/dev/null); then
    pid=$(awk '$1 == "pid" && $2 == "=" && $3 ~ /^[0-9]+$/ {print $3; exit}' <<<"$job")
    if [[ -n $pid ]]; then pids+=("$pid"); fi
    launchctl bootout "$domain/$label"
  fi
  # Keep the old Mac services from returning at login and competing for the Feishu bot.
  if [[ -f $HOME/Library/LaunchAgents/$label.plist ]]; then
    launchctl disable "$domain/$label"
  fi
done
for pid in "${pids[@]+${pids[@]}}"; do
  for ((attempt = 1; attempt <= 30; attempt++)); do
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    sleep 1
  done
  if kill -0 "$pid" 2>/dev/null; then printf '本机服务进程 %s 尚未退出。\n' "$pid" >&2; exit 1; fi
done
for port in "${ALTER_WEB_PORT:-4317}" "${ALTER_GATEWAY_PORT:-4300}"; do
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null; then
    printf '本机端口 %s 仍在监听，请停止对应服务。\n' "$port" >&2
    exit 1
  fi
done

rsync -a --exclude='.env*' --exclude='*.sqlite' --exclude='*.sqlite3' \
  --exclude='*.sqlite-wal' --exclude='*.sqlite-shm' --exclude='*.sqlite-journal' \
  --exclude='*.sqlite3-wal' --exclude='*.sqlite3-shm' --exclude='*.sqlite3-journal' \
  -- "$source_dir/" "$stage/data/"
find "$source_dir" -name '.env*' -prune -o -type f \( -name '*.sqlite' -o -name '*.sqlite3' \) -print0 >"$stage/databases"
while IFS= read -r -d '' db; do
  relative=${db#"$source_dir/"}
  out="$stage/data/$relative"
  mkdir -p -- "$(dirname -- "$out")"
  # Services are stopped, so a read-write open is safe and lets SQLite recover a leftover WAL,
  # which a read-only open refuses ("unable to open database file").
  sqlite3 -batch -bail "$db" ".backup $stage/snapshot.sqlite"
  mv -- "$stage/snapshot.sqlite" "$out"
done <"$stage/databases"

# rsync passes a plain command path to both GNU rsync and the macOS openrsync client.
remote_rsync='if [ "${1:-}" != --locked ]; then
  exec flock -n "$HOME/app-configs/alter/deploy.lock" sh "$0" --locked "$@"
fi
shift
'"$remote_check"$'\numask 077\nmkdir -p data\ncd "$HOME"\nexec rsync "$@"'
candidate=$(ssh -o BatchMode=yes SM '
  set -eu
  path=$(mktemp /tmp/alter-migrate-receive.XXXXXX)
  if cat >"$path"; then printf "%s\n" "$path"
  else rm -f -- "$path"; exit 1
  fi' <<<"$remote_rsync")
[[ $candidate =~ ^/tmp/alter-migrate-receive\.[A-Za-z0-9]{6}$ ]] || { printf '%s\n' 'SM 返回的临时脚本路径无效。' >&2; exit 1; }
receiver=$candidate
rsync -a --delay-updates -e 'ssh -o BatchMode=yes' \
  --rsync-path="sh $receiver" \
  -- "$stage/data/" SM:app-configs/alter/data/
printf '%s\n' '迁移已同步。按 deploy/sm/README.md 启动 SM Brain，核对数据和飞书，再切换网关流量。'
