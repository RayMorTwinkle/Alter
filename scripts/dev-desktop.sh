#!/bin/bash
set -euo pipefail
set +x
umask 077

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
state="$HOME/Library/Caches/alter-dev"
lock="$state.lock"
origin=http://127.0.0.1:4390
prod_origin=https://alter.raymor.top
labels=(org.alter.node.devtest org.alter.node.devprod)
electron="$state/Electron.app/Contents/MacOS/Electron"
gateway="$repo/packages/gateway/src/main.ts"
user=devuser
mode=local

fail() { printf '%s\n' "$*" >&2; exit 1; }
usage() { fail '用法：scripts/dev-desktop.sh up [--prod] [--user admin|devuser] | down [--wipe] | status'; }

command=${1:-}
case $command in
  up)
    shift
    if [[ ${1:-} == --prod ]]; then
      mode=prod user=admin
      shift
    fi
    if (($# == 2)) && [[ $1 == --user && ( $2 == admin || $2 == devuser ) ]]; then user=$2
    elif (($# != 0)); then usage
    fi ;;
  down) if (($# > 2)) || { (($# == 2)) && [[ $2 != --wipe ]]; }; then usage; fi ;;
  status) (($# == 1)) || usage ;;
  *) usage ;;
esac
[[ $(uname -s) == Darwin ]] || fail '开发版桌面环境仅支持 macOS。'
dev_brain_runtime=
if [[ $mode == prod ]]; then
  node_home="$state/prod-node" label=${labels[1]} server=$prod_origin
  if [[ $user == devuser ]]; then
    node_home="$state/prod-dev-node"
    dev_brain_runtime="$state/prod-brain-runtime"
  fi
else node_home="$state/node" label=${labels[0]} server=$origin
fi
for dir in "$state" "$state"/{node,prod-node,prod-dev-node,prod-brain-runtime,gateway,users,Electron.app,dist,build,workspace}; do
  [[ ! -L $dir ]] || fail "开发缓存目录不能是符号链接：$dir"
done

running_pid() {
  local pid workdir files
  [[ -r $state/$1.pid ]] || return 1
  { IFS= read -r pid && IFS= read -r workdir; } 2>/dev/null <"$state/$1.pid" || return 1
  [[ $pid =~ ^[1-9][0-9]*$ && -n $workdir ]] || return 1
  # A reused PID won't have this run's private working directory.
  files=$(lsof -a -u "$UID" -p "$pid" -d cwd -Fn 2>/dev/null) || return 1
  [[ $files == *$'\n'"n$workdir" ]] || return 1
  printf '%s\n' "$pid"
}

record_pid() {
  printf '%s\n' "$2" "$workdir" >"$state/$1.pid"
}

gateway_ready() {
  local pid
  pid=$(running_pid gateway) &&
    lsof -a -p "$pid" -iTCP:4390 -sTCP:LISTEN -t >/dev/null 2>&1 &&
    curl -q --noproxy '*' --max-time 2 -fsS "$origin/healthz" >/dev/null 2>&1
}

helper_pid() {
  /bin/launchctl print "gui/$UID/$1" 2>/dev/null | awk '$1 == "pid" && $2 == "=" { print $3 }'
}

status() {
  local pid login home=$state/node current= account=
  if [[ -r $state/mode ]]; then read -r current account <"$state/mode" || true; fi
  if [[ $current == prod ]]; then
    if [[ $account == devuser ]]; then home=$state/prod-dev-node
    else home=$state/prod-node account=admin
    fi
    printf '模式：正式站（%s，账号 %s）\n' "$prod_origin" "$account"
  else
    if [[ $current == local ]]; then printf '模式：本地%s\n' "${account:+（账号 ${account}）}"; fi
    if gateway_ready; then printf '网关：运行中（%s）\n' "$origin"
    elif running_pid gateway >/dev/null; then printf '网关：进程运行中，端口尚未就绪\n'
    else printf '网关：未运行\n'
    fi
  fi
  if pid=$(running_pid app); then
    printf 'App：运行中（PID %s）\n' "$pid"
    login=$(cat "$home/desktop-dev-user" 2>/dev/null) || login=未登录
  else
    printf 'App：未运行\n'
    login=未登录
  fi
  for name in "${labels[@]}"; do
    if pid=$(helper_pid "$name") && [[ -n $pid ]]; then printf 'helper %s：运行中（PID %s）\n' "$name" "$pid"; fi
  done
  printf '登录账号：%s\n' "$login"
}

stop_process() {
  local pid i
  if pid=$(running_pid "$1"); then
    kill -TERM "$pid" 2>/dev/null || true
    for ((i=0; i<100; i++)); do
      running_pid "$1" >/dev/null || break
      sleep 0.2
    done
    if running_pid "$1" >/dev/null; then
      printf '等待 %s（PID %s）退出超时。\n' "$1" "$pid" >&2
      return 1
    fi
  fi
  rm -f -- "$state/$1.pid"
}

down() {
  local i run_dir helper failed=0
  stop_process app || failed=1
  for helper in "${labels[@]/#/gui/$UID/}"; do
    /bin/launchctl print "$helper" >/dev/null 2>&1 || continue
    /bin/launchctl bootout "$helper" >/dev/null 2>&1 || true
    for ((i=0; i<50; i++)); do
      /bin/launchctl print "$helper" >/dev/null 2>&1 || break
      sleep 0.1
    done
    if /bin/launchctl print "$helper" >/dev/null 2>&1; then
      printf '无法卸载开发 helper（%s）。\n' "$helper" >&2
      failed=1
    fi
  done
  # The gateway handles SIGTERM and waits for its managed Brain processes.
  stop_process gateway || failed=1
  rm -f -- "$state"/{node,prod-node,prod-dev-node}/desktop-dev-user "$state/mode" || failed=1
  if ((failed == 0)); then
    for run_dir in "$state"/run.*; do rmdir -- "$run_dir" 2>/dev/null || true; done
  fi
  return "$failed"
}

provision_accounts() {
  node --input-type=module - "$state" "$origin" <<'JS'
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [state, origin] = process.argv.slice(2);
async function request(action, route, body, cookie) {
  const headers = cookie ? { cookie } : {};
  if (body !== undefined) headers["content-type"] = "application/json";
  let response;
  try {
    response = await fetch(origin + route, { method: body === undefined ? "GET" : "POST", headers,
      body: JSON.stringify(body), signal: AbortSignal.timeout(20_000), redirect: "error" });
  } catch { throw new Error(`${action}失败（无法连接本地网关或请求超时）`); }
  if (!response.ok) throw new Error(`${action}失败（HTTP ${response.status}）`);
  return response;
}
const password = username => readFileSync(join(state, username + ".password"), "utf8").trim();
async function logIn(username) {
  const response = await request(`登录 ${username}`, "/gateway/login", { username, password: password(username) });
  return response.headers.getSetCookie()[0].split(";")[0];
}
try {
  const admin = await logIn("admin");
  const users = await (await request("查询测试账号", "/gateway/admin/users", undefined, admin)).json();
  if (!users.some(user => user.username === "devuser")) {
    const { code } = await (await request("创建邀请码", "/gateway/admin/invites", {}, admin)).json();
    await request("注册 devuser", "/gateway/register", { username: "devuser", password: password("devuser"), invite: code });
  }
  const devuser = await logIn("devuser");
  // New accounts have no cloud Brain until the app enables one on this Mac, so only admin's page must load here.
  await request("加载 admin 的应用页", "/app", undefined, admin);
  for (const [username, cookie] of Object.entries({ admin, devuser })) {
    await request(`退出 ${username} 的验证会话`, "/gateway/logout", {}, cookie);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
JS
}

if [[ $command == status ]]; then status; exit 0; fi
if [[ $mode == prod && $user == devuser ]]; then
  prod_devuser_password=${ALTER_PROD_DEVUSER_PASSWORD_FILE:-"$HOME/.config/alter/prod-devuser.password"}
  [[ -f $prod_devuser_password && -r $prod_devuser_password && -s $prod_devuser_password ]] ||
    fail "正式站 devuser 的密码文件不存在、不可读或为空：$prod_devuser_password（可用 ALTER_PROD_DEVUSER_PASSWORD_FILE 指定）。"
fi
mkdir -p -- "${state%/*}" || fail "无法创建开发缓存的上级目录：${state%/*}"
shlock -p "$$" -f "$lock" || fail '无法取得开发环境锁，请检查是否正在执行 up 或 down，或是否有缓存目录写入权限。'
starting=false
stage='停止上一次的开发环境'
trap 'rc=$?; if ((rc)) && "$starting"; then down || true; fi; rm -f -- "$lock"; exit "$rc"' EXIT
trap 'printf "%s失败（退出码 %s）。状态和日志目录：%s\n" "$stage" "$?" "$state" >&2' ERR
trap 'fail "已中断：$stage。"' INT TERM

down
if [[ $command == down ]]; then
  if [[ ${2:-} == --wipe ]]; then
    stage='清理开发缓存'
    rm -rf -- "$state"
  fi
  status
  exit 0
fi

stage='检查 Node.js、pnpm 和本地端口'
unset NODE_OPTIONS NODE_USE_ENV_PROXY ELECTRON_RUN_AS_NODE ELECTRON_OVERRIDE_DIST_PATH
[[ $(node -p 'process.versions.node.split(".")[0]') == 24 ]] || fail '请先切换到仓库要求的 Node.js 24。'
command -v pnpm >/dev/null || fail '找不到 pnpm，请先安装仓库依赖。'
if [[ $mode == prod ]]; then
  stage='准备正式站登录密码'
  if [[ $user == admin ]]; then
    [[ -n ${ALTER_WEB_PASSWORD:-} ]] || fail '正式站 admin 需要在调用脚本的子 shell 导出 ALTER_WEB_PASSWORD（source .env）。'
  fi
  mkdir -p -- "$state"
  chmod 700 "$state"
  password_file="$state/prod-$user.password"
  [[ ! -L $password_file && ( ! -e $password_file || -f $password_file ) ]] || fail "密码路径必须是普通文件：$password_file"
  (
    pending=$(mktemp "$password_file.XXXXXX")
    trap 'rm -f -- "$pending"' EXIT
    if [[ $user == admin ]]; then printf '%s\n' "$ALTER_WEB_PASSWORD" >"$pending"
    else cat <"$prod_devuser_password" >"$pending"
    fi
    [[ -s $pending ]] || fail '正式站登录密码文件为空。'
    chmod 600 "$pending"
    mv -f -- "$pending" "$password_file"
  )
else
  password_file="$state/$user.password"
fi
for port in 4390 4391 4392; do
  [[ $mode == local ]] || break
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN -t >/dev/null 2>&1; then
    fail "端口 $port 已被占用，请先释放端口再启动开发环境。"
  fi
done
# Inherit model settings only. Production paths, launch settings and connector credentials stay out.
for key in ${!ALTER_@}; do
  case $key in
    ALTER_LLM_BASE_URL|ALTER_LLM_API_KEY|ALTER_MAIN_MODEL|ALTER_TASK_MODEL|ALTER_MAIN_THINKING|ALTER_TASK_THINKING|ALTER_FIRST_TOKEN_TIMEOUT_MS|ALTER_APPROVAL_MODEL|ALTER_DEV_CDP_PORT) ;;
    *) unset "$key" ;;
  esac
done
for key in ${!FEISHU_@} ${!LARK_@} ${!MAIL_@} ${!IMAP_@} ${!SMTP_@}; do unset "$key"; done
export ALTER_RUNTIME=development
for key in ALTER_LLM_BASE_URL ALTER_LLM_API_KEY ALTER_MAIN_MODEL ALTER_TASK_MODEL; do
  [[ $mode == local ]] || break
  [[ -n ${!key:-} ]] || fail "缺少模型配置 $key，请先在调用脚本的子 shell 导出模型配置。"
done

stage='构建 Web 和桌面端'
cd -- "$repo"
# The local Brain bundle includes the Web build. The production admin uses the hub's Brain.
[[ $mode == prod && $user == admin ]] || pnpm -C packages/web build
pnpm -C packages/desktop build
if [[ $mode == local ]]; then
  # The app downloads this bundle when it enables a Brain on this Mac, which a new account does at first sign-in.
  mkdir -p -- "$state/gateway/brain-runtime"
  ALTER_BRAIN_RUNTIME="$state/gateway/brain-runtime" node scripts/build-brain-runtime.mjs
elif [[ -n $dev_brain_runtime ]]; then
  ALTER_BRAIN_RUNTIME="$dev_brain_runtime" node scripts/build-brain-runtime.mjs
fi

stage='初始化开发缓存和密码'
mkdir -p -- "$node_home"
chmod 700 "$state"
for account in admin devuser; do
  file="$state/$account.password"
  [[ ! -L $file && ( ! -e $file || -f $file ) ]] || fail "密码路径必须是普通文件：$file"
  if [[ ! -e $file ]]; then touch "$file"; fi
  chmod 600 "$file"
  if [[ ! -s $file ]]; then openssl rand -hex 32 >"$file"; fi
done
if [[ ! -e $node_home/desktop.json ]]; then
  printf '%s\n' '{"autostart":false,"keepAlive":true,"onboarded":true}' >"$node_home/desktop.json"
fi
if [[ ! -e $node_home/config.json && ! -e $node_home/desktop-roots.json ]]; then
  mkdir -p -- "$state/workspace"
  node -e 'console.log(JSON.stringify([process.argv[1]]))' "$state/workspace" >"$node_home/desktop-roots.json"
fi

cd -- "$(mktemp -d "$state/run.XXXXXX")"
workdir=$(pwd -P)
starting=true
printf '%s %s\n' "$mode" "$user" >"$state/mode"
if [[ $mode == local ]]; then
stage='启动开发网关'
(
  export ALTER_GATEWAY_HOST=127.0.0.1 ALTER_GATEWAY_PORT=4390 ALTER_GATEWAY_DATA="$state/gateway"
  export ALTER_ADMIN_INSTANCE=http://127.0.0.1:4391 ALTER_INSTANCE_BASE_PORT=4392
  export ALTER_WEB_PASSWORD="$(cat "$state/admin.password")" ALTER_HEARTBEAT=off ALTER_BROWSER=node
  exec /usr/bin/nohup node "$gateway"
) </dev/null >"$state/gateway.log" 2>&1 &
record_pid gateway "$!"
for ((i=0; i<100; i++)); do
  gateway_ready && break
  running_pid gateway >/dev/null || break
  sleep 0.2
done
gateway_ready || fail "开发网关未能监听 4390，请查看 $state/gateway.log。"

stage='准备测试账号和实例'
provision_accounts || fail "测试账号或实例未就绪，请查看 $state/gateway.log。"
printf '网关已就绪，admin 和 devuser 均可登录。\n'
fi

stage='准备 Electron 和复制桌面资源'
electron_source="$repo/packages/desktop/node_modules/electron"
if [[ ! -x $electron_source/dist/Electron.app/Contents/MacOS/Electron ]]; then
  node "$electron_source/install.js"
fi
rsync -a --delete "$electron_source/dist/Electron.app/" "$state/Electron.app/"
# The stock bundle carries Electron's icon; give the dev app Alter's so the Dock shows it.
cp "$repo/packages/desktop/build/icon.icns" "$state/Electron.app/Contents/Resources/electron.icns"
# usernoted validates the running bundle against Launch Services. Register it
# explicitly so we can still exec Electron and track its PID and working directory.
plist="$state/Electron.app/Contents/Info.plist"
/usr/bin/plutil -replace CFBundleIdentifier -string top.raymor.alter.dev "$plist"
/usr/bin/plutil -replace CFBundleName -string "Alter Dev" "$plist"
/usr/bin/plutil -replace CFBundleDisplayName -string "Alter Dev" "$plist"
/usr/bin/plutil -replace NSMicrophoneUsageDescription -string "Alter 在电脑上接听手机来电时需要使用麦克风" "$plist"
/usr/bin/codesign --force --deep --sign - "$state/Electron.app"
/usr/bin/codesign --verify --deep --strict "$state/Electron.app"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$state/Electron.app"
rsync -a --delete "$repo/packages/desktop/dist/" "$state/dist/"
rsync -a "$repo/packages/desktop/package.json" "$state/"
mkdir -p -- "$state/build"
rsync -a "$repo/packages/desktop/build"/trayTemplate*.png "$state/build/"
printf '桌面资源已复制到 %s。\n' "$state"

stage='启动开发 App'
(
  unset ALTER_LLM_BASE_URL ALTER_LLM_API_KEY ALTER_MAIN_MODEL ALTER_TASK_MODEL ALTER_MAIN_THINKING ALTER_TASK_THINKING ALTER_FIRST_TOKEN_TIMEOUT_MS ALTER_APPROVAL_MODEL
  export ALTER_DESKTOP_LABEL="$label" ALTER_NODE_HOME="$node_home" ALTER_DESKTOP_SERVER="$server" ALTER_DESKTOP_UPDATES=off
  export ALTER_DESKTOP_DEV_LOGIN="$user:$password_file" npm_config_cache="$state/npm-cache"
  if [[ $mode == prod ]]; then export ALTER_DESKTOP_DEV_REMOTE=1 ALTER_DESKTOP_NAME="Mac 开发版"; fi
  if [[ -n $dev_brain_runtime ]]; then export ALTER_DEV_BRAIN_RUNTIME="$dev_brain_runtime"; fi
  # ALTER_DEV_CDP_PORT exposes the window to the Chrome DevTools protocol for headless clicks and screenshots.
  exec /usr/bin/nohup "$electron" "$state" --no-proxy-server ${ALTER_DEV_CDP_PORT:+--remote-debugging-port=$ALTER_DEV_CDP_PORT}
) </dev/null >"$state/app.log" 2>&1 &
record_pid app "$!"
# After a Brain update the runtime install can take up to two minutes before the Brain starts.
for ((i=0; i<960; i++)); do
  running_pid app >/dev/null || break
  if [[ -s $node_home/desktop-dev-user ]] && pid=$(helper_pid "$label") && [[ -n $pid ]] &&
    node -e 'try { const s = require(process.argv[1]); if (s.pid === +process.argv[2] && s.state === "在线") process.exit(0) } catch {} process.exit(1)' "$node_home/status.json" "$pid"; then
    starting=false
    status
    exit 0
  fi
  sleep 0.25
done
fail "开发 App 未能完成登录或配对，请查看 $state/app.log 和 $node_home/node.log。"
