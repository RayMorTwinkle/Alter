import { execFile } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Permission } from "@alter/node-protocol";
import { acpAdapter, listAcpSessions } from "../adapters/acp.ts";
import { dshFrames, dshLog, dshTitle, escapeSegment, logTime } from "../adapters/dsh-history.ts";
import { apiVersion, modelSetting, pathSetting, type ExecutorPlugin, type ReadContext } from "../executor-plugin.ts";
import { cliProbe, isFile, ready } from "../executor-probe.ts";
import { atMs, blocks, findTranscript, jsonl, object, parseRow, Transcript, transcriptLocation } from "../session-transcript.ts";

const args = ["--profile", "acp"];
export function permissionEnv(permission: Permission, base = process.env): NodeJS.ProcessEnv {
  return { ...base, DSH_PERMISSION_MODE: { restricted: "read-only", auto: "workspace-write", full: "danger-full-access" }[permission] };
}

// Windows installers record where they put the app; the DeepSeek Harness desktop installer lets
// users pick any folder, so the uninstall entry is the only reliable pointer.
async function windowsInstallDirs(displayName: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const reg = path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
  const run = async (args: string[]) => {
    signal.throwIfAborted();
    try { return (await promisify(execFile)(reg, args, { env, signal, windowsHide: true })).stdout; }
    catch (error) {
      if ((error as { code?: string | number }).code === 1) return ""; // Registry key not present.
      throw error;
    }
  };
  const dirs: string[] = [];
  for (const hive of ["HKCU", "HKLM"]) {
    const found = await run(["query", hive + "\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall", "/s", "/f", displayName, "/d", "/e"]);
    for (const key of found.split(/\r?\n/).filter(line => /^HKEY_/.test(line))) {
      const values = await run(["query", key.trim()]);
      const value = (name: string) => values.match(new RegExp("^\\s*" + name + "\\s+REG_\\w+\\s+(.+)$", "m"))?.[1]?.trim();
      const location = value("InstallLocation")?.replace(/^"(.*)"$/, "$1");
      const icon = value("DisplayIcon")?.replace(/,\d+$/, "").replace(/^"(.*)"$/, "$1");
      const dir = location || (icon && path.win32.dirname(icon));
      if (dir) dirs.push(dir);
    }
  }
  return dirs;
}

// Desktop apps that bundle a CLI outside PATH. Most people install DeepSeek Harness as the desktop
// app, and the npm build of dsh is unreliable on Windows.
export async function desktopCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, signal = AbortSignal.timeout(5000)) {
  if (platform === "win32") {
    const defaults = [env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, "Programs", "DeepSeek Harness"),
      env.ProgramFiles && path.win32.join(env.ProgramFiles, "DeepSeek Harness")].filter(Boolean) as string[];
    return [...await windowsInstallDirs("DeepSeek Harness", env, signal), ...defaults]
      .map(dir => path.win32.join(dir, "resources", "runtime", "cli", "bin", "dsh.cmd"));
  }
  if (platform === "darwin") {
    return ["/Applications", env.HOME && path.posix.join(env.HOME, "Applications")].filter(Boolean)
      .map(dir => path.posix.join(dir!, "DeepSeek Harness.app", "Contents", "Resources", "runtime", "cli", "bin", "dsh"));
  }
  return [];
}

async function* dshJsonl(file: string, signal: AbortSignal) {
  if (!file.endsWith(".zstd")) { yield* jsonl(file, signal); return; }
  for await (const frame of dshFrames(file, signal)) {
    for (const line of frame.split("\n")) if (line.trim()) yield parseRow(line);
  }
}

function dshItem(log: Transcript, row: Record<string, unknown>) {
  const data = object(row.data), at = atMs(row.time);
  const message = object(data.message);
  if (row.type === "user/message" && (!data.source || object(data.source).kind === "user")) log.message(data, at, "user");
  if (row.type === "assistant/message") {
    // Tool declarations are separate durable tool/call events.
    const content = Array.isArray(message.content)
      ? blocks(message.content).filter(part => part.type !== "toolCall" && part.type !== "tool_use" && part.type !== "tool-call")
      : message.content;
    log.message({ content }, at, "assistant");
  }
  if (row.type === "tool/call") log.call(data.callId, data.name, data.arguments, at);
  if (row.type === "tool/result") {
    log.result(message.toolCallId ?? message.callId, message.toolName ?? message.name, message.content,
      message.isError === true || data.error !== undefined, at);
  }
}

function read(context: ReadContext) {
  const { env, roots, sessionId, metadataOnly } = context;
  const config = env.DSH_HOME || path.join(homedir(), ".dsh");
  const folder = escapeSegment(sessionId);
  return findTranscript(context, [path.join(config, "sessions")], 2,
    (name, parent) => parent === folder && /^session(?:\.v[0-4])?\.jsonl(?:\.zstd)?$/.test(name), async rows => {
      for await (const row of rows) {
        if (row.type !== "session" || row.id !== sessionId) break;
        const location = transcriptLocation(roots, row.cwd);
        if (metadataOnly) return { ...location, items: [] };
        const log = new Transcript();
        for await (const message of rows) dshItem(log, message);
        return { ...location, items: log.items };
      }
    }, dshJsonl);
}

export const dsh: ExecutorPlugin = {
  apiVersion, id: "dsh", priority: 10, name: "DeepSeek Harness", version: "1.0.0", command: "dsh", settings: [modelSetting, pathSetting],
  requiresSystemNode: true,
  detect: cliProbe("dsh", async ({ env, home }) => {
    const config = env.DSH_HOME || path.join(home, ".dsh");
    if (env.DEEPSEEK_API_KEY?.trim() || await isFile(path.join(config, ".credentials.yaml"))) return ready;
    return { ...ready, reason: "未检测登录" };
  }, { desktop: desktopCandidates }),
  start: acpAdapter(args, permissionEnv),
  sessions: {
    async list(context) {
      const logs = new Map<string, string>();
      const rows = await listAcpSessions(args, context, async row => {
        const file = dshLog(row);
        row.updatedAt = await logTime(file);
        logs.set(row.sessionId, file);
      });
      for (const row of rows) {
        const log = logs.get(row.sessionId);
        if (log && row.updatedAt !== undefined) row.title = await dshTitle(log, context.signal);
      }
      return rows;
    },
    read,
  },
};
