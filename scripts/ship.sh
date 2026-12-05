#!/bin/bash
# 合并用户批准的 PR，清理工作树和分支，再启动生产部署。用法：scripts/ship.sh <PR编号> <获批提交SHA>
set -eu
set -o pipefail

if [[ ${ALTER_ROLE:-} == user || ( -n ${ALTER_USER_ID:-} && ${ALTER_ROLE:-} != admin ) ]]; then
  printf '%s\n' '只有管理员实例可部署。' >&2
  exit 1
fi
if (($# != 2)); then
  printf '%s\n' '用法：scripts/ship.sh <PR编号> <获批提交SHA>' >&2
  exit 2
fi
pr=$1 sha=$2
export ALTER_DEPLOY_TARGET=${ALTER_DEPLOY_TARGET:-sm}
case $ALTER_DEPLOY_TARGET in
  local|sm) ;;
  *) printf '%s\n' 'ALTER_DEPLOY_TARGET 必须是 local 或 sm。' >&2; exit 2 ;;
esac

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
cd -- "$repo"
if [[ $(git branch --show-current) != main || -n $(git status --porcelain) ]]; then
  printf '%s\n' "生产仓库 $repo 必须在 main 且工作区干净。" >&2
  exit 1
fi

branch=$(gh pr view "$pr" --json headRefName --jq .headRefName)
# --match-head-commit 让 GitHub 在 PR 头提交不是获批版本时拒绝合并。
gh pr merge "$pr" --squash --match-head-commit "$sha"
printf '%s\n' "PR #${pr} 已合并（${sha}）。"

# 合并成功后才清理。Codex 沙箱会在工作树里留下未跟踪的缓存，所以强制移除。
worktree=$(git worktree list --porcelain | awk -v ref="refs/heads/$branch" '
  /^worktree / { path = substr($0, 10) }
  $1 == "branch" && $2 == ref { print path }')
if [[ -n $worktree ]]; then git worktree remove --force -- "$worktree"; fi
git branch -D -- "$branch" 2>/dev/null || true
git push -q origin --delete -- "$branch" 2>/dev/null || true

# SM 部署从 origin/main 构建；本机 main 也跟上，部署脚本本身和本机节点用的是这份代码。
if [[ $ALTER_DEPLOY_TARGET == sm ]]; then
  git pull -q --ff-only origin main
  pnpm install --frozen-lockfile --silent
  # The Mac node runs from this checkout. Restart it only while it has no running task (no child processes).
  node_pid=$(launchctl print "gui/$UID/org.alter.node" 2>/dev/null | awk '$1 == "pid" {print $3}')
  if [[ -n $node_pid ]] && ! pgrep -P "$node_pid" >/dev/null; then
    launchctl kickstart -k "gui/$UID/org.alter.node" && printf '%s\n' '本机节点已重启到新代码。'
  elif [[ -n $node_pid ]]; then
    printf '%s\n' '本机节点正在执行任务，未重启；空闲后运行 launchctl kickstart -k gui/$UID/org.alter.node。'
  fi
fi
exec "$repo/scripts/deploy-detached.sh"
