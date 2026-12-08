import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import type { Harness, HarnessId, HarnessState } from "@alter/node-protocol";

export type ProbeExec = (file: string, args: string[], options: {
  env: NodeJS.ProcessEnv; signal: AbortSignal; cwd?: string; discardOutput?: boolean;
}) => Promise<{ code: number | null; stdout: string; stderr: string }>;

type Readiness = { state: HarnessState } & Pick<Harness, "reason" | "models">;

export async function isFile(file: string) {
  try { return (await stat(file)).isFile(); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

async function codexModel(file: string, signal: AbortSignal) {
  if (!await isFile(file)) return;
  // Only inspect top-level model, which precedes the first TOML table.
  const input = createReadStream(file, { encoding: "utf8", end: 64 * 1024 - 1, signal });
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (/^\s*\[/.test(line)) break;
      if (!/^\s*model\s*=/.test(line)) continue;
      const value = /^\s*model\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/.exec(line);
      if (!value) throw new Error("无效的 Codex model 配置");
      const model: string = value[2] ?? JSON.parse('"' + value[1] + '"');
      return model.trim() || undefined;
    }
  } finally { input.destroy(); }
}

export async function harnessReadiness(id: HarnessId, executable: string, options: {
  env: NodeJS.ProcessEnv; platform: NodeJS.Platform; exec: ProbeExec; signal: AbortSignal;
  piModels?: (signal: AbortSignal) => Promise<string[]>; piModel?: string;
}): Promise<Readiness> {
  const { env, platform, exec, signal } = options;
  const home = (platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME) || homedir();
  const ready = { state: "ready" } as const;
  const setup = (reason: string): Readiness => ({ state: "needs_setup", reason });
  switch (id) {
    case "claude-code": {
      const config = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
      if (env.ANTHROPIC_API_KEY?.trim() || await isFile(path.join(config, ".credentials.json"))) return ready;
      if (platform === "darwin") {
        const { code } = await exec("/usr/bin/security", ["find-generic-password", "-s", "Claude Code-credentials"],
          { env, signal, discardOutput: true });
        if (code === 0) return ready;
        if (code !== 44) return setup("Claude Code 钥匙串探测失败");
      }
      return setup("未登录 Claude Code");
    }
    case "codex": {
      const config = env.CODEX_HOME || path.join(home, ".codex");
      const hasAuth = env.OPENAI_API_KEY?.trim() || await isFile(path.join(config, "auth.json"));
      const model = await codexModel(path.join(config, "config.toml"), signal);
      return { ...(hasAuth ? ready : setup("未登录 Codex")), ...(model && { models: [model] }) };
    }
    case "opencode": {
      const dir = env.XDG_DATA_HOME || path.join(home, ".local", "share");
      const hasAuth = await isFile(path.join(dir, "opencode", "auth.json")) || !!env.OPENCODE_API_KEY?.trim();
      // Use the CLI's provider resolution, including config and environment, without reading auth.json.
      const { code, stdout } = await exec(executable, ["models"], { env, signal, cwd: home });
      if (code !== 0) return setup("opencode 模型列表探测失败");
      const models = [...new Set(stripVTControlCharacters(stdout).split(/\r?\n/).map(line => line.trim())
        .filter(line => /^[\w.-]+\/[\w.@:+/-]+$/.test(line)))];
      // OpenCode lists its built-in free catalogue even before a provider has been configured.
      const configured = models.length > 0 && (hasAuth || models.some(model => !model.startsWith("opencode/")));
      return { ...(configured ? ready : setup("opencode 未配置可用的模型供应商")), ...(models.length && { models }) };
    }
    case "dsh": {
      const config = env.DSH_HOME || path.join(home, ".dsh");
      if (env.DEEPSEEK_API_KEY?.trim() || await isFile(path.join(config, ".credentials.yaml"))) return ready;
      return { ...ready, reason: "未检测登录" };
    }
    case "pi": {
      const models = await options.piModels?.(signal);
      if (!models?.length) return setup("没有可用模型");
      if (options.piModel && !models.includes(options.piModel))
        return { ...setup("固定模型不在网关可用模型列表中"), models };
      return { ...ready, models };
    }
  }
}
