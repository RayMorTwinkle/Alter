import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { atomicWrite, lock, windowsUserSid } from "../../node/src/config.ts";
import { desktopRun, requestDesktopStop } from "../../node/src/desktop-control.ts";
import type { Helper, NodeState, Options } from "./helper.ts";

const exec = promisify(execFile);
const system = () => path.join(process.env.SystemRoot || "C:\\Windows", "System32");
const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const literal = (s: string) => "'" + s.replaceAll("'", "''") + "'";
let sid: string | undefined;

function taskName(label: string) {
  // Take over the executable in the existing CLI task without changing the node's identity.
  return "Alter Node " + (sid ??= windowsUserSid()) + (label === "org.alter.node" ? "" : " " + label);
}

const powershell = () => path.join(system(), "WindowsPowerShell", "v1.0", "powershell.exe");
const scheduler = (...args: string[]) =>
  exec(path.join(system(), "schtasks.exe"), args, { windowsHide: true, timeout: 15_000 });

async function taskRunning(name: string) {
  const script = `$scheduler = New-Object -ComObject Schedule.Service
$scheduler.Connect()
try { [int]$scheduler.GetFolder('\\').GetTask(${literal(name)}).GetInstances(0).Count }
catch [System.IO.FileNotFoundException] { 0 }`;
  const { stdout } = await exec(powershell(), ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64")], { timeout: 10_000, windowsHide: true });
  return Number(stdout.trim()) > 0;
}

export function windowsTaskXml(user: string, shell: string, helper: Helper, options: Options) {
  const env = { ALTER_NODE_HOME: helper.nodeHome!, ALTER_NODE_PATH_PREFIX: helper.pathPrefix ?? "",
    ALTER_DESKTOP_HELPER: "1", ELECTRON_RUN_AS_NODE: "1", ALTER_DESKTOP_ELECTRON: helper.program,
    ALTER_DESKTOP_PI: helper.piEntry ?? "" };
  // Keep the user's live PATH on login, so newly installed agents can be found.
  const args = literal('"' + helper.script + '" run');
  const command = ["$ErrorActionPreference = 'Stop'", ...Object.entries(env).map(([key, value]) => `$env:${key} = ${literal(value)}`),
    `$node = Start-Process -FilePath ${literal(helper.program)} -ArgumentList ${args} -WorkingDirectory ${literal(helper.nodeHome!)} -WindowStyle Hidden -Wait -PassThru` +
      ` -RedirectStandardOutput ${literal(path.join(helper.nodeHome!, "node.log"))} -RedirectStandardError ${literal(path.join(helper.nodeHome!, "node-error.log"))}`,
    "exit $node.ExitCode"].join("\r\n");
  const encoded = Buffer.from(command, "utf16le").toString("base64");
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  ${options.autostart ? `<Triggers><LogonTrigger><UserId>${xml(user)}</UserId></LogonTrigger></Triggers>` : ""}
  <Principals><Principal id="user"><UserId>${xml(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    ${options.keepAlive ? "<RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>" : ""}</Settings>
  <Actions Context="user"><Exec><Command>${xml(shell)}</Command><Arguments>-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${encoded}</Arguments></Exec></Actions>
</Task>\n`;
}

function activeLock(dir: string, name: string) {
  try { lock(dir, name)(); return false; }
  catch (error) {
    if ((error as { errcode?: number }).errcode === 5) return true;
    throw error;
  }
}

async function stop(label: string, dir: string) {
  const name = taskName(label);
  const registered = await scheduler("/Query", "/TN", name).then(() => true, () => false);
  const run = desktopRun(dir);
  if (run) requestDesktopStop(dir, run.id);
  else if (registered) await scheduler("/End", "/TN", name).catch(() => {});
  for (let i = 0; i < 120; i++) {
    if (!activeLock(dir, "desktop-helper") && !activeLock(dir, "run") && !activeLock(dir, "brain-run") &&
        (!registered || !await taskRunning(name))) return;
    await delay(250);
  }
  throw new Error("节点还未停止，请等待当前任务结束后重试");
}

// Tray, sign-in and settings can request a change at the same time.
let pending = Promise.resolve();
function serialize(work: () => Promise<void>) {
  const result = pending.then(work);
  pending = result.catch(() => {});
  return result;
}

export function stopWindowsNode(label: string, dir: string) {
  return serialize(() => stop(label, dir));
}

export function removeWindowsNodeTask(label: string, dir: string) {
  return serialize(async () => {
    await stop(label, dir);
    const name = taskName(label);
    if (await scheduler("/Query", "/TN", name).then(() => true, () => false)) await scheduler("/Delete", "/TN", name, "/F");
  });
}

export function startWindowsNode(helper: Helper, options: Options, restart: boolean) {
  return serialize(async () => {
    const dir = helper.nodeHome!;
    const name = taskName(helper.label);
    const definition = windowsTaskXml(sid!, powershell(), helper, options);
    const file = path.join(dir, "desktop-task.xml");
    const registered = await scheduler("/Query", "/TN", name).then(() => true, () => false);
    const changed = !registered || await readFile(file, "utf16le").catch(() => "") !== "\uFEFF" + definition;
    if (restart || (registered && changed)) await stop(helper.label, dir);
    if (changed) {
      // The desktop-helper lock opens the directory before writing the definition.
      activeLock(dir, "desktop-helper");
      await writeFile(file, "\uFEFF" + definition, "utf16le");
      try { await scheduler("/Create", "/TN", name, "/XML", file, "/F"); }
      catch (error) { atomicWrite(file, ""); throw error; }
    }
    if (activeLock(dir, "run") || activeLock(dir, "desktop-helper")) return;
    await scheduler("/Run", "/TN", name);
  });
}

export async function windowsNodeState(dir: string): Promise<NodeState> {
  const run = desktopRun(dir);
  const active = !!run || activeLock(dir, "run");
  try {
    const { pid, state } = JSON.parse(await readFile(path.join(dir, "status.json"), "utf8"));
    if (!run || run.pid === pid) return { loaded: active, pid: active ? pid : null, state };
  } catch { /* The node has not written its status yet. */ }
  return { loaded: active, pid: run?.pid ?? null, state: active ? "正在启动" : null };
}
