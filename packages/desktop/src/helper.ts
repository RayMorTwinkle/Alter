import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { atomicWrite } from "../../node/src/config.ts";

const run = promisify(execFile);
const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// Same label as `alter-node install-service`, so installing the app replaces a CLI-managed node on this account.
export const defaultLabel = "org.alter.node";

export type Options = { autostart: boolean; keepAlive: boolean };
export type Helper = { label: string; program: string; script: string; nodeHome?: string; searchPath: string; pathPrefix?: string };
export type NodeState = { loaded: boolean; pid: number | null; state: string | null };

export function loadOptions(dir: string): Options {
  try { return { autostart: true, keepAlive: true, ...JSON.parse(readFileSync(path.join(dir, "desktop.json"), "utf8")) }; }
  catch { return { autostart: true, keepAlive: true }; }
}

export function saveOptions(dir: string, options: Options) {
  mkdirSync(dir, { recursive: true });
  atomicWrite(path.join(dir, "desktop.json"), JSON.stringify(options, null, 2));
}

// The app binary runs as plain Node for the helper, so users need no separate Node install.
// KeepAlive restarts a crashed or killed node; a clean exit (stopping from the app) stays stopped.
export function launchAgent(helper: Helper, options: Options) {
  const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: "1", PATH: helper.searchPath };
  if (helper.nodeHome) env.ALTER_NODE_HOME = helper.nodeHome;
  if (helper.pathPrefix) env.ALTER_NODE_PATH_PREFIX = helper.pathPrefix;
  const log = path.join(homedir(), "Library/Logs/Alter/node.log");
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(helper.label)}</string>
  <key>ProgramArguments</key><array><string>${xml(helper.program)}</string><string>${xml(helper.script)}</string><string>run</string></array>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join("")}</dict>
  <key>RunAtLoad</key>${options.autostart ? "<true/>" : "<false/>"}
  ${options.keepAlive ? "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>" : ""}
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
}

const domain = () => "gui/" + process.getuid!();
const plistFile = (label: string) => path.join(homedir(), "Library/LaunchAgents", label + ".plist");

// Rewritten on every launch, so moving or updating the app keeps the agent pointing at the current binary.
export async function startNode(helper: Helper, options: Options, restart = false) {
  const file = plistFile(helper.label);
  mkdirSync(path.dirname(file), { recursive: true });
  mkdirSync(path.join(homedir(), "Library/Logs/Alter"), { recursive: true });
  const next = launchAgent(helper, options);
  const changed = !existsSync(file) || readFileSync(file, "utf8") !== next;
  if (changed) {
    atomicWrite(file, next);
    await run("/bin/launchctl", ["bootout", `${domain()}/${helper.label}`]).catch(() => {});
  }
  const { loaded } = await nodeState(helper.label, "");
  if (!loaded) await run("/bin/launchctl", ["bootstrap", domain(), file]);
  await run("/bin/launchctl", ["kickstart", ...(restart && loaded ? ["-k"] : []), `${domain()}/${helper.label}`]);
}

export async function stopNode(label: string) {
  await run("/bin/launchctl", ["bootout", `${domain()}/${label}`]).catch(() => {});
  // bootout returns before the job is gone; wait so the status shown next is accurate.
  for (let i = 0; i < 30 && (await nodeState(label, "")).loaded; i++) await new Promise(r => setTimeout(r, 100));
}

export async function nodeState(label: string, dir: string): Promise<NodeState> {
  let printed = "", loaded = true;
  try { printed = (await run("/bin/launchctl", ["print", `${domain()}/${label}`])).stdout; }
  catch { loaded = false; }
  const pid = Number(/^\s*pid = (\d+)/m.exec(printed)?.[1]) || null;
  let state: string | null = null;
  try {
    // status.json outlives the process: while running, trust only the running pid's; when stopped, it holds the final state.
    const status = JSON.parse(readFileSync(path.join(dir, "status.json"), "utf8"));
    if (!pid || status.pid === pid) state = status.state ?? null;
  } catch {}
  return { loaded, pid, state };
}
