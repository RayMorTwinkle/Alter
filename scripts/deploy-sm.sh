#!/bin/bash
set -euo pipefail

if [[ ${ALTER_ROLE:-} == user || ( -n ${ALTER_USER_ID:-} && ${ALTER_ROLE:-} != admin ) ]]; then
  printf '%s\n' '只有管理员实例可部署。' >&2
  exit 1
fi
ref=${1:-origin/main}
if (($# > 1)) || [[ ! $ref =~ ^[a-zA-Z0-9][a-zA-Z0-9._/-]*$ ]]; then
  printf '%s\n' '用法：scripts/deploy-sm.sh [提交 SHA 或已拉取的 Git 引用]' >&2
  exit 2
fi

# The ref is validated before SSH passes it through the remote shell.
remote=$(cat <<'REMOTE'
set -euo pipefail
umask 077
ref=$1
project="$HOME/app-configs/alter"
# SM reaches GitHub and npm far faster through its local mihomo proxy (ServerX proxy/README_DEPLOY.md).
git_proxy=${ALTER_SM_GIT_PROXY-http://127.0.0.1:7890}
build_proxy=${ALTER_SM_BUILD_PROXY-http://172.17.0.1:7890}
compose_file="$project/docker-compose.yml"
[[ -f $compose_file ]] || { printf '找不到 %s\n' "$compose_file" >&2; exit 1; }
cd -- "$project"
exec 9>"$project/deploy.lock"
flock -n 9 || { printf '%s\n' 'SM 上已有部署或迁移正在运行。' >&2; exit 1; }
mkdir -p -- "$project/data"
logfile="$project/data/deploy.log"
touch -- "$logfile"
# The container runs as node (UID 1000) and reads this log to report deployment results.
chown 1000:1000 -- "$project/data" "$logfile"
chmod 640 -- "$logfile"
deploy_id=$(cat /proc/sys/kernel/random/uuid)

log() {
  local line
  line="$(date -u +'%Y-%m-%dT%H:%M:%SZ') $*"
  printf '%s\n' "$line" | tee -a "$logfile"
}

compose() {
  local tag=$1
  shift
  ALTER_TAG="$tag" docker compose -f "$compose_file" "$@"
}

current_tag() {
  local container image
  container=$(compose bootstrap ps -aq brain) || return 1
  if [[ -z $container ]]; then printf '%s\n' none; return; fi
  image=$(docker inspect --format '{{.Config.Image}}' "$container") || return 1
  [[ $image =~ ^alter:([a-f0-9]{7,64})$ ]] || return 1
  printf '%s\n' "${BASH_REMATCH[1]}"
}

http_status() {
  compose "$1" exec -T brain curl -q --noproxy '*' --silent --output /dev/null --max-time 2 \
    --write-out '%{http_code}' "http://127.0.0.1:$2/healthz" </dev/null 2>/dev/null || true
}

healthy() {
  local attempt brain gateway
  for ((attempt = 1; attempt <= 15; attempt++)); do
    brain=$(http_status "$1" 4317)
    gateway=$(http_status "$1" 4300)
    log "健康检查 $attempt/15：Brain ${brain:-000}，网关 ${gateway:-000}"
    if [[ $brain == 200 && $gateway == 200 ]]; then return 0; fi
    if ((attempt < 15)); then sleep 2; fi
  done
  return 1
}

fetch_source() {
  local attempt
  for attempt in 1 2 3; do
    if { [[ -d $HOME/alter-src/.git ]] ||
         HTTPS_PROXY=$git_proxy GIT_TERMINAL_PROMPT=0 git clone --no-checkout https://github.com/RayMorTwinkle/Alter.git "$HOME/alter-src" </dev/null; } &&
       HTTPS_PROXY=$git_proxy GIT_TERMINAL_PROMPT=0 git -C "$HOME/alter-src" fetch origin </dev/null; then
      return 0
    fi
    log "拉取源码失败（$attempt/3）"
    if ((attempt < 3)); then sleep 2; fi
  done
  return 1
}

publish_result() {
  local at
  at=$(date -u +'%Y-%m-%dT%H:%M:%SZ')
  printf '%s 部署 ID %s\n%s 结果 %s，部署前 %s，当前 %s\n' \
    "$at" "$deploy_id" "$at" "$1" "$before" "$2" | tee -a "$logfile"
}

# The image is built as root under umask 077 (set above for secrets), but the container runs as UID 1000:
# checkout files must stay world-readable or Node cannot read package.json files inside the image.
# Builds also leave cache behind; on a 40 GB disk shared with other services it filled the disk once.
ensure_space() {
  local free
  free=$(df -Pk / | awk 'NR == 2 {print $4}')
  if ((free < 4 * 1024 * 1024)); then
    log "磁盘剩余 $((free / 1024)) MB，清理构建缓存"
    docker builder prune -f </dev/null >/dev/null || return 1
    free=$(df -Pk / | awk 'NR == 2 {print $4}')
  fi
  if ((free < 3 * 1024 * 1024)); then log "磁盘剩余 $((free / 1024)) MB，不足 3 GB，放弃构建"; return 1; fi
}

build_image() {
  local subjects=
  if [[ $before != none && $before != "${sha:0:12}" ]]; then
    subjects=$(git -C "$HOME/alter-src" log -20 --format=%s "$before..$sha" -- 2>/dev/null) || subjects=
    subjects=${subjects:0:4000}
  fi
  docker build ${build_proxy:+--build-arg "HTTPS_PROXY=$build_proxy" --build-arg "HTTP_PROXY=$build_proxy"} \
    --build-arg "ALTER_COMMIT=$sha" --build-arg "ALTER_BUILD_FROM=$before" --build-arg "ALTER_BUILD_SUBJECTS=$subjects" \
    -t "alter:${sha:0:12}" "$HOME/alter-src" </dev/null
}

prune_images() {
  local tag kept=0
  local current=$1 tags
  [[ $current != unknown ]] || return 0
  # Keep only the current tag and one rollback tag; each image carries a few hundred MB of unique layers.
  if [[ $current != none ]]; then kept=$((kept + 1)); fi
  if [[ $before != none && $before != "$current" ]]; then kept=$((kept + 1)); fi
  tags=$(docker image ls alter --format '{{.Tag}}') || return 1
  while IFS= read -r tag; do
    [[ $tag =~ ^[a-f0-9]{7,64}$ && $tag != "$before" && $tag != "$current" ]] || continue
    if ((kept < 2)); then kept=$((kept + 1))
    else docker image rm "alter:$tag" </dev/null || true
    fi
  done <<<"$tags"
}

before=$(current_tag) || {
  before=unknown
  log '无法识别当前 Brain 的镜像 tag'
  publish_result rollback_failed unknown
  exit 1
}
log "开始部署 ${ref}（部署前 ${before}）"
if ! fetch_source ||
   ! sha=$(git -C "$HOME/alter-src" rev-parse --verify "$ref^{commit}") ||
   ! (umask 022 && git -C "$HOME/alter-src" checkout --detach "$sha" </dev/null) ||
   ! chmod -R a+rX -- "$HOME/alter-src/apps" "$HOME/alter-src/packages" "$HOME/alter-src/plugins" "$HOME/alter-src/scripts" ||
   ! ensure_space ||
   ! build_image; then
  log '构建前或构建时失败，检查现有服务'
  if [[ $before != none ]] && healthy "$before"; then publish_result rolled_back "$before"
  else publish_result rollback_failed "$before"
  fi
  prune_images "$before" || log '清理旧镜像失败'
  exit 1
fi
tag=${sha:0:12}
log "构建完成 alter:$tag"
if compose "$tag" up -d </dev/null && healthy "$tag"; then
  publish_result success "$tag"
  prune_images "$tag" || log '清理旧镜像失败'
  docker builder prune -f </dev/null >/dev/null || log '清理构建缓存失败'
else
  log "恢复部署前镜像 $before"
  if [[ $before != none ]] && compose "$before" up -d </dev/null && healthy "$before"; then
    publish_result rolled_back "$before"
    prune_images "$before" || log '清理旧镜像失败'
  else
    current=$(current_tag) || current=unknown
    publish_result rollback_failed "$current"
    prune_images "$current" || log '清理旧镜像失败'
  fi
  exit 1
fi
REMOTE
)

# SSH to SM sometimes drops during the handshake. Retry only when the remote script printed nothing,
# so a deployment that already started is never run twice.
out=$(mktemp)
trap 'rm -f -- "$out"' EXIT
for attempt in 1 2 3 4 5; do
  status=0
  ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 SM bash -s -- "$ref" <<<"$remote" | tee "$out" || status=$?
  if ((status != 255)) || [[ -s $out ]]; then exit "$status"; fi
  printf 'SSH 连接 SM 失败，第 %s 次重试\n' "$attempt" >&2
  sleep 5
done
exit 255
