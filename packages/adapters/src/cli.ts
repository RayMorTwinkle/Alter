import { spawn } from "node:child_process";
import { cliEffectFor, type CliEffectRules } from "@alter/node-protocol";
import { reply } from "./types.ts";
import { expandMap, type CliConfig, type Connection, type Expand } from "./types.ts";

export function cliRules({ command, args, effects }: CliConfig): CliEffectRules | undefined {
  return effects && { effects, ...(!args?.length && /(?:^|[\\/])gh(?:\.exe)?$/i.test(command) && { ghApi: true as const }) };
}

export async function discoverCli(config: CliConfig, name: string, expand: Expand, lifetime: AbortSignal): Promise<Connection> {
  const prefix = await Promise.all((config.args ?? []).map(expand));
  const env = { ...process.env, ...await expandMap(config.env, expand) };
  function run(args: string[], input: string | undefined, signal: AbortSignal, limit: number, cwd = config.cwd) {
    const timeout = AbortSignal.timeout(config.timeoutMs ?? 120_000);
    const stop = AbortSignal.any([timeout, signal]);
    stop.throwIfAborted();
    return new Promise<{ output: string; code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const child = spawn(config.command, [...prefix, ...args], { cwd, env, shell: false, stdio: "pipe" });
      const kill = () => {
        child.kill("SIGKILL");
        // Descendants may still hold the pipe descriptors after the command exits.
        child.stdout.destroy(); child.stderr.destroy(); child.stdin.destroy();
      };
      stop.addEventListener("abort", kill, { once: true });
      let output = "";
      for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text: string) => {
        if (output.length < limit) output += text.slice(0, limit - output.length);
      });
      child.on("error", reject);
      child.stdin.on("error", (e: NodeJS.ErrnoException) => { if (e.code !== "EPIPE") reject(e); });
      child.stdin.end(input);
      child.once("close", (code, exitSignal) => {
        stop.removeEventListener("abort", kill);
        if (stop.aborted) reject(new Error(timeout.aborted ? "CLI timed out" : "CLI cancelled"));
        else resolve({ code, signal: exitSignal, output });
      });
    });
  }
  const rules = cliRules(config);
  const effectFor = rules && ((input: unknown) => cliEffectFor(rules, input));
  const list = (prefixes?: string[][]) => prefixes?.map(prefix => prefix.join(" ")).join("、") || "无";
  const summary = rules && `只读：${list(rules.effects.read)}；不可撤销需审批：${list(rules.effects.irreversible)}；其余按写入处理`;
  const help = config.help?.trim() || (await run(["--help"], undefined, lifetime, 4000)).output;
  return { tools: [{ name: "run", defaultEffect: "write", effectFor,
    description: [name, summary, config.readOnly && "仅执行只读子命令", help.slice(0, 4000)].filter(Boolean).join("\n"),
    inputSchema: { type: "object", properties: { args: { type: "array", items: { type: "string" } }, stdin: { type: "string" } },
      required: ["args"], additionalProperties: false },
    async call({ args, stdin }, signal, cwd) {
      if (!Array.isArray(args) || !args.every(v => typeof v === "string") || (stdin !== undefined && typeof stdin !== "string")) throw new Error("Invalid CLI arguments");
      if (config.readOnly && effectFor?.({ args }) !== "read") throw new Error("CLI adapter only allows read operations");
      const result = await run(args, stdin, signal, 20_000, cwd);
      return reply(JSON.stringify(result), result.code !== 0);
    },
  }] };
}
