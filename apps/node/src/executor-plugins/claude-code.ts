import { listSessions as claudeSessions } from "@anthropic-ai/claude-agent-sdk";
import { homedir } from "node:os";
import path from "node:path";
import { claude } from "../adapters/claude.ts";
import { apiVersion, modelSetting, pathSetting, type ExecutorPlugin, type ReadContext } from "../executor-plugin.ts";
import { cliProbe, isFile, ready, setup } from "../executor-probe.ts";
import { atMs, findTranscript, object, Transcript, transcriptLocation } from "../session-transcript.ts";

function read(context: ReadContext) {
  const { roots, sessionId, metadataOnly } = context;
  const config = process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude");
  return findTranscript(context, [path.join(config, "projects")], 1, name => name === sessionId + ".jsonl", async rows => {
    for await (const row of rows) {
      if (row.sessionId !== sessionId || typeof row.cwd !== "string") continue;
      const log = new Transcript();
      let reportedCwd = row.cwd;
      let location = transcriptLocation(roots, reportedCwd);
      function add(message: Record<string, unknown>) {
        if (message.sessionId !== sessionId || message.isSidechain || message.isMeta) return;
        if (typeof message.cwd === "string" && message.cwd !== reportedCwd) {
          location = transcriptLocation(roots, message.cwd);
          reportedCwd = message.cwd;
        }
        if (!metadataOnly) log.message(object(message.message), atMs(message.timestamp), message.type);
      }
      add(row);
      for await (const message of rows) add(message);
      return { ...location, items: log.items };
    }
  });
}

export const claudeCode: ExecutorPlugin = {
  apiVersion, id: "claude-code", priority: 40, name: "Claude Code", version: "1.0.0", command: "claude", settings: [modelSetting, pathSetting],
  detect: cliProbe("claude", async ({ env, platform, home, exec, signal }) => {
    const config = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
    if (env.ANTHROPIC_API_KEY?.trim() || await isFile(path.join(config, ".credentials.json"))) return ready;
    if (platform === "darwin") {
      const { code } = await exec("/usr/bin/security", ["find-generic-password", "-s", "Claude Code-credentials"],
        { env, signal, discardOutput: true });
      if (code === 0) return ready;
      if (code !== 44) return setup("Claude Code 钥匙串探测失败");
    }
    return setup("未登录 Claude Code");
  }),
  start: claude.start,
  sessions: {
    async list({ cwd, add, results }) {
      for (const s of await claudeSessions({ dir: cwd, includeWorktrees: false })) {
        if (s.cwd) await add({ sessionId: s.sessionId, cwd: s.cwd, title: s.customTitle || s.summary, updatedAt: s.lastModified });
      }
      return results();
    },
    read,
  },
};
