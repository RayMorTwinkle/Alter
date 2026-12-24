import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withCancel } from "@earendil-works/chord/context";
import type { Context, JsonObject, ToolExecutionApi, ToolRegistration, Tx } from "./runtime.ts";
import { schemaReference, toolArgumentError } from "./tool-validation.ts";

type CommandEffect = "read" | "write" | "irreversible";
type ArgumentSchema = Record<string, unknown> & { type?: string; description?: string; enum?: unknown[]; default?: unknown; const?: unknown;
  properties?: Record<string, ArgumentSchema>; required?: string[]; items?: ArgumentSchema; minimum?: number;
  anyOf?: ArgumentSchema[]; oneOf?: ArgumentSchema[]; allOf?: ArgumentSchema[] };
export type CommandSubcommand = {
  name: string; tool: string; description: string; parameters: object; example?: JsonObject;
  effect(args: JsonObject): CommandEffect;
};
export type CommandDeclaration = {
  name: string; description: string;
  subcommands(tx: Tx, node?: string, name?: string): Promise<CommandSubcommand[]>;
};

export type PluginCommandOptions = {
  name: string;
  description: string;
  capability: { id: string; actions: readonly { name: string; effect: string; effectFor?(args: unknown): string }[] };
  tools: readonly ToolRegistration[];
  examples?: Record<string, JsonObject>;
  available?: (tx: Tx) => boolean | Promise<boolean>;
};

export function createPluginCommand(options: PluginCommandOptions): CommandDeclaration {
  const prefix = options.capability.id + "_";
  const actionsByName = new Map(options.capability.actions.map(action => [action.name, action]));
  const subs: CommandSubcommand[] = [];
  for (const tool of options.tools) {
    if (!tool.name.startsWith(prefix)) continue;
    const actionName = tool.name.slice(prefix.length);
    const policy = actionsByName.get(actionName);
    if (!policy) continue;
    const subName = actionName.replaceAll("_", "-");
    subs.push({
      name: subName,
      tool: tool.name,
      description: tool.description,
      parameters: tool.parameters as object,
      ...(options.examples?.[subName] && { example: options.examples[subName] }),
      effect(args) {
        const eff = policy.effectFor ? policy.effectFor(args) : policy.effect;
        return eff === "read" || eff === "write" ? eff : "irreversible";
      },
    });
  }
  return {
    name: options.name,
    description: options.description,
    async subcommands(tx, _node, name) {
      if (options.available && !(await options.available(tx))) return [];
      return name === undefined ? subs : subs.filter(sub => sub.name === name);
    },
  };
}
type Prepared = { name: string; subcommand: string; arguments: JsonObject; effect: CommandEffect };
type Status = keyof typeof exitCodes;
const exitCodes = { ok: 0, tool_error: 1, usage_error: 2, denied: 3, awaiting_approval: 4 } as const;
const statusLabels: Record<Status, string> = {
  ok: "成功", tool_error: "工具出错", usage_error: "用法错误", denied: "已拒绝", awaiting_approval: "等待审批",
};
const nextSteps: Record<Status, string> = {
  ok: "", tool_error: "查看错误原因，处理后再决定是否重试。",
  usage_error: "运行命令的 --help 查看参数和示例。", denied: "向用户说明操作被拒绝，等待新的指示。",
  awaiting_approval: "等待用户决定；获批后可重试同一调用。",
};

export function commandReceipt(status: Status, message: string) {
  return { status, message, nextStep: nextSteps[status], exitCode: exitCodes[status] };
}

const oneLine = (text: string) => text.trim().split(/\r?\n|(?<=[.!?。！？])\s+/u, 1)[0];
const flagName = (key: string) => key.replace(/([a-z\d])([A-Z])/g, "$1-$2").replaceAll("_", "-").toLowerCase();
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function commandCatalog(tx: Tx, commands: Iterable<CommandDeclaration>) {
  const lines = await Promise.all([...commands].map(async command => {
    const subs = await command.subcommands(tx);
    if (subs.length) return command.name + " — " + command.description + "：" + subs.map(sub => sub.name).join("、");
  }));
  const available = lines.filter(Boolean);
  return available.length ? "\n可用命令（通过 brain_bash 调用，用 <命令> --help 查看用法。默认简短回执，--full 看全文，脚本编排用 --receipt json）：\n" + available.join("\n") : "";
}

function exampleShape(root: ArgumentSchema, schema: ArgumentSchema, seen = new Set<ArgumentSchema>()): ArgumentSchema {
  if (seen.has(schema)) return {};
  seen.add(schema);
  const ref = schemaReference(root, schema.$ref);
  const branch = (schema.anyOf ?? schema.oneOf)?.[0];
  const inherited = [ref, ...(schema.allOf ?? []), branch].filter(isObject)
    .map(part => exampleShape(root, part, seen));
  if (!inherited.length) return schema;
  const shapes = [...inherited, schema];
  return { ...Object.assign(Object.create(null), ...shapes),
    ...((schema.type === "object" || shapes.some(shape => shape.properties || shape.required)) && {
      properties: Object.assign(Object.create(null), ...shapes.map(shape => shape.properties)),
      required: [...new Set(shapes.flatMap(shape => shape.required ?? []))],
    }) };
}

function exampleValue(root: ArgumentSchema, schema: ArgumentSchema = root, hint?: unknown, ancestors = new Set<ArgumentSchema>()): unknown {
  if (ancestors.has(schema)) return "example";
  const path = new Set(ancestors).add(schema);
  schema = exampleShape(root, schema);
  if (schema.const !== undefined) return schema.const;
  if (schema.default !== undefined) return schema.default;
  if (schema.enum?.length) return schema.enum.includes(hint) ? hint : schema.enum[0];
  if (schema.type === "object" || schema.properties || schema.required) {
    const hints = isObject(hint) ? hint : {};
    const properties = schema.properties ?? {};
    const keys = new Set([...(schema.required ?? []), ...Object.keys(hints).filter(key => Object.hasOwn(properties, key))]);
    return Object.fromEntries([...keys].map(key => [key, exampleValue(root, properties[key] ?? {}, hints[key], path)]));
  }
  if (schema.type === "array") return [exampleValue(root, schema.items ?? {}, Array.isArray(hint) ? hint[0] : undefined, path)];
  if (schema.type === "number" || schema.type === "integer") return typeof hint === "number" ? hint : schema.minimum ?? 1;
  if (schema.type === "boolean") return typeof hint === "boolean" ? hint : true;
  if (schema.type === "null") return null;
  return typeof hint === "string" ? hint : "example";
}

export function commandExampleArguments(sub: CommandSubcommand) {
  const root = sub.parameters as ArgumentSchema;
  return exampleValue(root, root, sub.example);
}

function example(command: string, sub: CommandSubcommand) {
  const args = commandExampleArguments(sub);
  const parts = [command, sub.name];
  if (isObject(args)) {
    const { node, ...values } = args;
    if (typeof node === "string") parts.push("--node", shellQuote(node));
    if (Object.values(values).some(value => typeof value === "object")) parts.push("--json", shellQuote(JSON.stringify(values)));
    else for (const [key, value] of Object.entries(values)) {
      const text = String(value);
      const flag = "--" + flagName(key);
      if (text.startsWith("--")) parts.push(flag + "=" + shellQuote(text));
      else parts.push(flag, /^[\w./:@%+=,-]+$/.test(text) ? text : shellQuote(text));
    }
  }
  return parts.join(" ");
}

function help(command: CommandDeclaration, subs: CommandSubcommand[], detailed: boolean) {
  const header = detailed ? command.name + " " + subs[0]!.name : command.name;
  const acceptsNode = subs.some(sub => {
    const root = sub.parameters as ArgumentSchema;
    return Object.hasOwn(exampleShape(root, root).properties ?? {}, "node");
  });
  const lines = [header + " — " + (detailed ? subs[0]!.description : command.description),
    ...(acceptsNode ? ["指定电脑用 --node <名称或 ID>。"] : []),
    "每条命令默认给出简短回执，--full 或 ALTER_RECEIPT=full 始终显示完整纯文本（含动作生成的快照）。",
    "脚本编排用 --receipt json 或 ALTER_RECEIPT=json 获取完整 JSON 回执。",
    "参数可混用 --json '<object>' 和 --<param>，同名字段以旗标为准，顺序不限。",
    "布尔旗标可单独写（如 --slowly），也可显式赋值（如 --slowly true 或 --slowly false）。",
    "数组和对象放进 --json，也可作为单个旗标的 JSON 值。每个字段旗标只传一次，多份 --json 的键须各不相同。"];
  for (const sub of subs) {
    lines.push("  " + sub.name + " — " + (oneLine(sub.description) || sub.tool), "    例如 " + example(command.name, sub));
    if (!detailed) continue;
    const root = sub.parameters as ArgumentSchema;
    const schema = exampleShape(root, root);
    for (const [key, field] of Object.entries(schema.properties ?? {})) {
      if (key === "node") continue;
      const type = typeof field.$ref === "string" ? exampleShape(root, field).type : field.type;
      lines.push("    --" + flagName(key) + " <" + (type ?? "JSON") + ">" +
        (schema.required?.includes(key) ? " (必填)" : "") + (field.description ? " — " + oneLine(field.description) : ""));
    }
  }
  return { ...commandReceipt("ok", lines.join("\n")), help: true,
    nextStep: detailed ? "按示例传入参数执行。" : "运行 " + command.name + " <子命令> --help 查看参数。" };
}

function parseArgs(words: string[], sub: CommandSubcommand, node?: string) {
  const root = sub.parameters as ArgumentSchema;
  const properties = exampleShape(root, root).properties ?? {};
  const keys = new Map(Object.keys(properties).filter(key => key !== "node").map(key => [flagName(key), key]));
  const flags: JsonObject = {};
  let json: JsonObject = {};
  function set(key: string, value: JsonObject[string]) {
    if (Object.hasOwn(flags, key)) throw new Error("参数重复 " + key);
    Object.defineProperty(flags, key, { value, enumerable: true, writable: true, configurable: true });
  }
  for (let i = 0; i < words.length; i++) {
    const token = words[i]!;
    const equal = token.indexOf("=");
    const flag = equal === -1 ? token : token.slice(0, equal);
    const key = flag.startsWith("--") && keys.get(flag.slice(2));
    if (!key && flag !== "--json") throw new Error("未知参数 " + token);
    const field = key ? properties[key] : undefined;
    const type = field && (typeof field.$ref === "string" ? exampleShape(root, field).type : field.type);
    let value = equal === -1 ? words[i + 1] : token.slice(equal + 1);
    if (equal === -1 && (value === undefined || value.startsWith("--"))) {
      if (type !== "boolean") throw new Error(flag + " 需要一个值");
      value = "true";
    } else if (equal === -1) i++;

    if (!key) {
      const parsed: unknown = JSON.parse(value!);
      if (!isObject(parsed) || Object.hasOwn(parsed, "node")) throw new Error("--json 需要一个 JSON 对象。用 --node 指定电脑。");
      const duplicate = Object.keys(parsed).find(key => Object.hasOwn(json, key));
      if (duplicate !== undefined) throw new Error("--json 字段重复 " + duplicate);
      json = { ...json, ...parsed };
    } else {
      set(key, type === "string" || !type && properties[key]?.enum?.every(item => typeof item === "string") ? value! : JSON.parse(value!));
    }
  }
  if (node !== undefined) set("node", node);
  const args = { ...json, ...flags };
  const error = toolArgumentError(sub.parameters, args);
  if (error) throw new Error(error);
  return args;
}

async function prepare(command: CommandDeclaration, argv: string[], api: ToolExecutionApi, ctx: Context) {
  try {
    // Routing flags belong to the CLI; literal values beginning with '--' can use --flag=value.
    const options = argv.slice();
    const nodeIndex = options.findIndex(value => value === "--node" || value.startsWith("--node="));
    let node: string | undefined;
    if (nodeIndex !== -1) {
      const token = options[nodeIndex]!;
      const separate = token === "--node";
      node = separate ? options[nodeIndex + 1] : token.slice("--node=".length);
      if (!node || separate && node.startsWith("--")) throw new Error("--node 需要电脑名称或 ID");
      options.splice(nodeIndex, separate ? 2 : 1);
    }
    const [name, ...words] = options;
    const list = !name || name === "--help";
    const subs = await api.commit(tx => command.subcommands(tx, node, list ? undefined : name), ctx)
      .catch(error => commandReceipt("tool_error", errorText(error)));
    if (!Array.isArray(subs)) return subs;
    if (!subs.length) return commandReceipt(list ? "tool_error" : "usage_error", list ?
      "当前没有可用的 " + command.name + " 子命令。" : "当前没有可用的子命令 " + command.name + " " + name);
    if (list) {
      if (words.length) throw new Error("请使用 " + command.name + " --help");
      return help(command, subs, false);
    }
    const sub = subs[0]!;
    if (words.length === 1 && words[0] === "--help") return help(command, subs, true);
    const args = parseArgs(words, sub, node);
    return { name: command.name, subcommand: sub.name, arguments: args, effect: sub.effect(args) };
  } catch (error) { return commandReceipt("usage_error", errorText(error)); }
}

const commandKey = /^command:(read|write|irreversible):[a-f0-9-]+(?::(full))?$/;
export function isCapabilityCommandCall(id: string | undefined) {
  return id !== undefined && id.includes("/") && commandKey.test(id.slice(id.lastIndexOf("/") + 1));
}

export function wantsFullCapabilityOutput(id: string) {
  return id.includes("/") && commandKey.exec(id.slice(id.lastIndexOf("/") + 1))?.[2] === "full";
}

export function declaredCommandEffect(call: { id: string; parent?: { callId: string } }) {
  const key = call.parent && call.id.slice(call.parent.callId.length + 1);
  return (key && commandKey.exec(key)?.[1] || undefined) as CommandEffect | undefined;
}

// The broker reports policy outcomes through the blocked-tool diagnostic. Tool output cannot set this marker.
const approvalPrefix = "Alter command receipt ";
export const commandApprovalBlock = (status: "denied" | "awaiting_approval", message: string) =>
  approvalPrefix + JSON.stringify(commandReceipt(status, message));

export type CommandAction = { tool: string; id?: string };

async function execute(command: CommandDeclaration, call: Prepared, full: boolean, api: ToolExecutionApi, ctx: Context, actions: CommandAction[]) {
  const node = typeof call.arguments.node === "string" ? call.arguments.node : undefined;
  const [sub] = await api.commit(tx => command.subcommands(tx, node, call.subcommand), ctx);
  if (!sub) return commandReceipt("tool_error", "子命令已不可用，请重新查看 --help。");
  const error = toolArgumentError(sub.parameters, call.arguments);
  if (error) return commandReceipt("usage_error", error);
  const key = "command:" + call.effect + ":" + randomUUID() + (full ? ":full" : "");
  const result = await api.executeTool(sub.tool, call.arguments, ctx, { key, progress: false });
  const diagnostic = result.diagnostics.find(item => item.severity === "error");
  const prefix = "Tool call blocked: " + approvalPrefix;
  if (diagnostic?.code === "blocked" && diagnostic.message.startsWith(prefix)) {
    return JSON.parse(diagnostic.message.slice(prefix.length)) as ReturnType<typeof commandReceipt>;
  }
  const status = result.isError ? diagnostic?.code === "invalid_arguments" ? "usage_error" : "tool_error" : "ok";
  const details = isObject(result.details) ? result.details : undefined;
  if (!result.isError) actions.push({ tool: sub.tool, ...(typeof details?.actionId === "string" && { id: details.actionId }) });
  const output = typeof details?.commandOutput === "string" ? details.commandOutput :
    Array.isArray(result.structuredOutput) ? result.structuredOutput.filter(item => isObject(item) && item.type === "text")
    : isObject(result.structuredOutput) && result.structuredOutput.type === "image" ? undefined : result.structuredOutput;
  const hasBody = typeof output === "string" ? output.length > 0 : Array.isArray(output) ? output.length > 0 : output !== undefined;
  const summary = typeof details?.commandSummary === "string" ? details.commandSummary : undefined;
  const shortOutput = typeof details?.commandShortOutput === "string" ? details.commandShortOutput : undefined;
  const message = result.isError ? hasBody ? "" : diagnostic?.message || command.name + " " + sub.name + " 执行失败。"
    : summary ?? command.name + " " + sub.name + " 已完成。";
  return { ...commandReceipt(status, message), ...(summary && { shortAction: summary }), ...(output !== undefined && { output }),
    ...(shortOutput !== undefined && { shortOutput }),
    ...(Array.isArray(details?.files) && { files: details.files, nodeName: details.nodeName, outputInFile: details.outputInFile }) };
}

// Only Node's built-ins are needed in the child. Use the running Brain's Node even in the desktop bundle.
function commandClient(name: string) {
  return `const name = ${JSON.stringify(name)};
const statusLabels = ${JSON.stringify(statusLabels)};
async function request(path, data) {
  const response = await fetch(process.env.ALTER_COMMAND_URL + path, {
    method: "POST", headers: { Authorization: "Bearer " + process.env.ALTER_COMMAND_TOKEN },
    body: JSON.stringify({ name, ...data }),
  });
  return response.json();
}
(async () => {
  let receipt;
  const argv = process.argv.slice(1);
  const fullIndex = argv.indexOf("--full");
  const full = fullIndex !== -1 || process.env.ALTER_RECEIPT === "full";
  if (fullIndex !== -1) argv.splice(fullIndex, 1);
  let json = fullIndex === -1 && process.env.ALTER_RECEIPT === "json";
  const receiptIndex = argv.findIndex(arg => arg === "--receipt" || arg.startsWith("--receipt="));
  try {
    if (receiptIndex !== -1) {
      const separate = argv[receiptIndex] === "--receipt";
      const format = separate ? argv[receiptIndex + 1] : argv[receiptIndex].slice("--receipt=".length);
      if (format === "json" || format === "text") {
        json = format === "json";
        argv.splice(receiptIndex, separate ? 2 : 1);
      } else receipt = ${JSON.stringify(commandReceipt("usage_error", "--receipt 的值应为 json 或 text。"))};
    }
    if (!receipt) {
      const prepared = await request("/prepare", { argv });
      receipt = prepared.status ? prepared : await request("/call", { ...prepared, full: full || json });
    }
  } catch (error) {
    receipt = ${JSON.stringify(commandReceipt("tool_error", "无法连接 Brain 命令服务"))};
    receipt.message += "：" + error.message;
  }
  const { nodeName, outputInFile, help, shortAction, shortOutput, message, nextStep, ...result } = receipt;
  process.exitCode = result.exitCode;
  if (json) {
    console.log(JSON.stringify({ ...result, ...(message?.trim() && { message }), ...(nextStep?.trim() && { nextStep }) }));
    return;
  }
  const body = typeof result.output === "string" ? result.output :
    Array.isArray(result.output) ? result.output.map(item => item.text).join("\\n") :
    result.output === undefined ? "" : JSON.stringify(result.output);
  const status = "状态：" + statusLabels[result.status] + "\\n";
  const line = value => value ? value + (value.endsWith("\\n") ? "" : "\\n") : "";
  const fileLines = (result.files ?? []).map(({ path, node }) => line("文件：" + path + "（节点 " + (nodeName ?? node) + "）")).join("");
  const nextLine = nextStep ? line("下一步：" + nextStep) : "";
  let text = status;
  const append = value => { text += line(value); };
  const content = body || message;
  const summaryOnly = shortAction && shortOutput === undefined;
  if (full || help) append(content);
  else if (summaryOnly) append(shortAction);
  else if (outputInFile && !shortAction) append("完整结果已写入文件。");
  else {
    append(shortAction);
    const preview = shortOutput ?? content;
    const lines = preview.match(/[^\\n]*\\n|[^\\n]+$/g) ?? [];
    let length = 0;
    let count = 0;
    for (const line of lines) {
      // A final line terminator does not count toward the text budget.
      const end = length + line.length;
      if (count === 15 || end - (line.endsWith("\\r\\n") ? 2 : line.endsWith("\\n") ? 1 : 0) > 1200) break;
      length = end;
      count++;
    }
    append(preview.slice(0, length) || (lines.length ? "结果详见全文。" : ""));
    if (count < lines.length) {
      const fullLines = (status + line(content) + fileLines + nextLine).split("\\n").length - 1;
      append("（已截断，共 " + fullLines + " 行；加 --full 查看全文）");
    }
  }
  process.stdout.write(text + (full || !summaryOnly ? fileLines : "") + nextLine);
})();
`;
}

export async function withCommandEnvironment<T>(names: Iterable<string>, lookup: (name: string) => CommandDeclaration | undefined,
  api: ToolExecutionApi, ctx: Context, actions: CommandAction[], run: (bin: string, env: Record<string, string>) => Promise<T>) {
  const bin = await mkdtemp(join(tmpdir(), "alter-commands-"));
  const token = randomBytes(32).toString("hex");
  const authorization = Buffer.from("Bearer " + token);
  const requests = withCancel(ctx);
  const server = createServer(async (req, res) => {
    const send = (body: object, code = 200) => {
      res.writeHead(code, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify(body));
    };
    const provided = Buffer.from(req.headers.authorization ?? "");
    if (provided.length !== authorization.length || !timingSafeEqual(provided, authorization)) {
      send(commandReceipt("denied", "Brain 命令凭证无效。"), 403);
      return;
    }
    try {
      if (req.method !== "POST" || !["/prepare", "/call"].includes(req.url ?? "")) {
        send(commandReceipt("usage_error", "未知的命令请求。"), 400);
        return;
      }
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of req as AsyncIterable<Buffer>) {
        length += chunk.length;
        if (length <= 256 * 1024) chunks.push(chunk);
        else {
          send(commandReceipt("usage_error", "命令参数过长。"), 413);
          return;
        }
      }
      let payload: unknown;
      try { payload = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* Invalid JSON. */ }
      if (!isObject(payload) || typeof payload.name !== "string") {
        send(commandReceipt("usage_error", "无效的命令请求。"), 400);
        return;
      }
      const command = lookup(payload.name);
      if (!command) {
        send(commandReceipt("usage_error", "命令当前不可用。"));
        return;
      }
      if (req.url === "/prepare" && Array.isArray(payload.argv) && payload.argv.every(arg => typeof arg === "string")) {
        send(await prepare(command, payload.argv as string[], api, requests.context));
      } else if (req.url === "/call" && typeof payload.subcommand === "string" && isObject(payload.arguments) &&
          (payload.effect === "read" || payload.effect === "write" || payload.effect === "irreversible")) {
        send(await execute(command, { name: payload.name, subcommand: payload.subcommand, arguments: payload.arguments, effect: payload.effect },
          payload.full === true, api, requests.context, actions));
      } else send(commandReceipt("usage_error", "无效的命令请求。"), 400);
    } catch (error) {
      if (!res.destroyed) send(commandReceipt("tool_error", errorText(error)));
    }
  });
  try {
    const node = (process.versions.electron || process.env.ELECTRON_RUN_AS_NODE === "1" ? "ELECTRON_RUN_AS_NODE=1 " : "") +
      "exec " + shellQuote(process.platform === "win32" ? process.execPath.replaceAll("\\", "/") : process.execPath);
    await writeFile(join(bin, "node"), "#!/bin/sh\n" + node + ' "$@"\n', { mode: 0o700 });
    for (const name of names) {
      if (!/^[a-z][a-z0-9-]*$/.test(name) || name === "node") throw new Error("Invalid command executable name: " + name);
      await writeFile(join(bin, name), (process.platform === "win32" ? "#!/bin/sh\nexport MSYS2_ARG_CONV_EXCL='*'\n" : "#!/bin/sh\n") + node + " -e " + shellQuote(commandClient(name)) + ' -- "$@"\n', { mode: 0o700 });
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Brain command service did not start");
    return await run(bin, { ALTER_COMMAND_URL: "http://127.0.0.1:" + address.port, ALTER_COMMAND_TOKEN: token });
  } finally {
    requests.cancel();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await rm(bin, { recursive: true, force: true });
  }
}
