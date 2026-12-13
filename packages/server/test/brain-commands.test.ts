import { createHash } from "node:crypto";
import { AllowedCapabilities, context } from "@alter/core";
import { browserFilesCapability, protocolVersion, type BrowserToolReport, type HubMessage } from "@alter/node-protocol";
import { expect, it, vi } from "vitest";
import { say, toolCall } from "../../core/test/fixtures/gateway.ts";
import { installedPlugins } from "../src/plugins.ts";
import { cleanup, setup } from "./web-fixture.ts";

async function fixture(now = Date.now, withBrowser = false) {
  const inputs: string[] = [], offered: string[][] = [], judged: string[] = [];
  const web = await setup(({ model, messages, tools }, res) => {
    const last = messages.at(-1)!;
    if (model === "offline/task") {
      if (tools?.some(tool => tool.function.name === "finish")) return toolCall(res, "finish", { summary: "Fixture done", refs: [] });
      judged.push(last.content);
      return say(res, JSON.stringify({ inScope: JSON.parse(last.content).call.arguments.target === "approved-target", reason: "Fixture decision" }));
    }
    const cmd = last.role === "user" && /\nCALL (.+)$/.exec(last.content);
    if (cmd) {
      offered.push(tools?.map(t => t.function.name) ?? []);
      inputs.push(JSON.stringify(messages.filter(message => message.role === "system" || message.role === "user")));
      const { tool, args } = JSON.parse(cmd[1]!);
      return toolCall(res, tool, args);
    }
    if (last.role === "tool") inputs.push(last.content);
    say(res, "收到");
  }, false, undefined, now, withBrowser ? (app, dir) => installedPlugins(app, dir, { ALTER_BROWSER: "node" }) : undefined, undefined,
  { leasing: false, approvalDefaultMs: 1500 });
  await web.login();
  async function call(tool: string, args: object) {
    expect((await web.post("/api/messages", { text: "CALL " + JSON.stringify({ tool, args }) })).status).toBe(202);
  }
  const bash = (command: string) => call("brain_bash", { command });
  const idle = () => web.app.main.waitForIdle(context);
  const pending = async () => (await web.state()).pending;
  async function answer(decision: string, expected = 204) {
    const [req] = await pending();
    return expect((await web.post("/api/permissions/" + req!.id, { decision })).status).toBe(expected);
  }
  return { ...web, inputs, offered, judged, call, bash, idle, pending, answer };
}

it("uses the window from click time, shows one hint, and keeps once, denial and revocation distinct", async () => {
  vi.stubEnv("ALTER_ROLE", "user");
  vi.stubEnv("ALTER_BRAIN_LOCAL", "1");
  cleanup.push(() => { vi.unstubAllEnvs(); });
  let at = Date.now();
  const web = await fixture(() => at);
  const initial = at;
  await web.bash("pwd");
  await expect.poll(web.pending).toMatchObject([{ tool: "brain_bash", title: "主会话正在使用额外能力", commandLine: "pwd",
    choices: ["once", "window", "always", "deny"] }]);
  expect(web.offered[0]).toContain("brain_bash");
  expect(web.offered[0]).not.toContain("enable_tool");
  at += 5 * 60_000;
  await web.answer("window");
  await web.idle();
  expect(web.inputs.at(-1)).toContain("建议用 dispatch_task 派任务");
  await web.bash("python3 -c 'print(1)'");
  await web.idle();
  expect(await web.pending()).toEqual([]);
  at = initial + 10 * 60_000 + 1;
  await web.bash("pwd");
  await web.idle();
  expect(await web.pending()).toEqual([]);
  expect(web.inputs.at(-1)).not.toContain("建议用 dispatch_task 派任务");

  at = initial + 15 * 60_000;
  await web.bash("pwd");
  await expect.poll(web.pending).toHaveLength(1);
  await web.answer("once");
  await web.idle();
  expect(web.inputs.at(-1)).not.toContain("建议用 dispatch_task 派任务");

  await web.bash("pwd");
  await expect.poll(web.pending).toHaveLength(1);
  await web.answer("always");
  await web.idle();
  expect(await (await web.read("/api/settings/always-allowed")).json()).toMatchObject({ capabilities: ["brain"] });
  await web.bash("pwd");
  await web.idle();
  expect(await web.pending()).toEqual([]);
  expect((await fetch(web.base + "/api/settings/always-allowed/brain", {
    method: "DELETE", headers: { cookie: web.sessionCookie(), "Content-Type": "application/json" },
  })).status).toBe(200);
  await web.bash("pwd");
  await expect.poll(web.pending).toHaveLength(1);
  await web.answer("deny");
  await web.idle();
  expect(web.inputs.at(-1)).toContain("user declined");
  expect(await (await web.read("/api/stats?range=all")).json()).toMatchObject({
    mainSession: { brainBash: 7, commandCalls: 0, dispatchTask: 0 }, approvals: { userDecisions: { window: 1 } },
  });
}, 15_000);

const object = (properties: object, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const field = { type: "string" };
const tools: BrowserToolReport[] = [
  { name: "browser_snapshot", description: "Read a snapshot. Extra notes.", inputSchema: object({}), effect: "read" },
  { name: "browser_navigate", description: "Navigate to a URL", inputSchema: object({ url: field }, ["url"]), effect: "read" },
  { name: "browser_click", description: "Click a target", inputSchema: object({ target: field }, ["target"]), effect: "write" },
  { name: "browser_tabs", description: "Manage tabs", inputSchema: object({ action: field }, ["action"]), effect: "write" },
];

async function connectBrowser(web: Awaited<ReturnType<typeof fixture>>, tools: BrowserToolReport[],
  result: (operation: Extract<HubMessage, { type: "browser.call" }>["operation"]) => object | string) {
  const { id } = (await web.app.nodes.create("Laptop"))!;
  const calls: Extract<HubMessage, { type: "browser.call" }>[] = [];
  const peer = { open: () => true, close() {}, send(frame: HubMessage) {
    if (frame.type !== "browser.call") return;
    calls.push(frame);
    const payload = result(frame.operation);
    void web.app.nodes.receive(id, peer, { type: "browser.result", callId: frame.callId,
      output: typeof payload === "string" ? payload : JSON.stringify(payload) });
  } };
  await web.app.nodes.hello(id, peer, { type: "hello", protocol: protocolVersion, nodeId: "laptop", name: "Laptop",
    platform: "darwin", nodeVersion: "24", roots: [], harnesses: [], tasks: [], capabilities: [browserFilesCapability],
    browser: { backend: "profile", available: true, revision: "browser-fixture", checks: [], tools } });
  return { id, calls };
}

it("discovers online commands, runs help and pipelines, and checks every browser call in a script", async () => {
  vi.stubEnv("ALTER_ROLE", "admin");
  cleanup.push(() => { vi.unstubAllEnvs(); });
  const web = await fixture(Date.now, true);
  web.app.settings.set("on");
  await web.bash("browser --help");
  await expect.poll(web.pending).toHaveLength(1);
  await web.answer("once");
  await web.idle();
  expect(web.inputs[0]).not.toContain("browser —");
  const { calls } = await connectBrowser(web, tools, operation => {
    const name = operation.command === "mcp" && operation.name;
    const text = name === "browser_snapshot" ? "snapshot from Laptop" :
      name === "browser_tabs" ? "### Result\n- 0: (current) [Example](https://example.com/)" : "browser result";
    return { isError: false, output: [{ type: "text", text }] };
  });

  await web.bash("browser --help && browser navigate --help && browser click --node Laptop --help");
  await expect.poll(web.pending).toMatchObject([{ commandLine: expect.stringContaining("browser navigate --help") }]);
  await web.answer("window");
  await web.idle();
  expect(web.inputs.at(-2)).toContain("browser — 操作和读取浏览器：snapshot、navigate、click、tabs");
  expect(web.inputs.at(-2)).toContain("--receipt json");
  expect(web.offered.at(-1)).toContain("brain_bash");
  expect(web.offered.at(-1)).not.toContain("browser_click");
  expect(web.inputs.at(-1)).toContain("browser navigate --url https://example.com");
  expect(web.inputs.at(-1)).toContain("browser click --target @21");
  expect(web.inputs.at(-1)).toContain("Read a snapshot.");
  expect(calls).toHaveLength(0);

  await web.bash("browser --receipt json snapshot | head -n 1; browser tabs --action list --receipt json; browser click --receipt=json");
  await web.idle();
  const receipts = () => JSON.parse(web.inputs.at(-1)!).stdout.trim().split("\n").map((line: string) => JSON.parse(line));
  expect(receipts()).toMatchObject([
    { status: "ok", exitCode: 0, output: expect.stringContaining("snapshot from Laptop") },
    { status: "ok", exitCode: 0 },
    { status: "usage_error", exitCode: 2 },
  ]);
  expect(await web.pending()).toEqual([]);

  const script = `const { spawnSync } = require("node:child_process");
for (const target of ["approved-target", "deny-target", "wait-target"]) {
  const json = target === "approved-target";
  const result = spawnSync("browser", ["click", "--target", target], {
    encoding: "utf8", env: { ...process.env, ALTER_RECEIPT: json ? "json" : "text" },
  });
  console.log(JSON.stringify({ ...(json ? JSON.parse(result.stdout) : { text: result.stdout }), processExitCode: result.status }));
}`;
  // Inside the window the script itself runs unasked; each browser write in it is still judged.
  await web.bash("node -e '" + script + "'");
  await expect.poll(web.pending, { timeout: 10_000 }).toMatchObject([{ title: "browser click", arguments: { target: "deny-target" } }]);
  await web.answer("window", 409);
  await web.answer("deny");
  await expect.poll(web.pending, { timeout: 10_000 }).toMatchObject([{ title: "browser click", arguments: { target: "wait-target" } }]);
  await web.idle();
  expect(receipts()).toMatchObject([
    { status: "ok", exitCode: 0, processExitCode: 0, message: expect.any(String) },
    { text: expect.stringMatching(/^状态：已拒绝\n[\s\S]+\n下一步：/), processExitCode: 3 },
    { text: expect.stringMatching(/^状态：等待审批\n[\s\S]+\n下一步：/), processExitCode: 4 },
  ]);
  expect(receipts()[0]).not.toHaveProperty("nextStep");
  expect(await web.pending()).toMatchObject([{ title: "browser click", deferred: true }]);
  expect(web.judged).toHaveLength(3);
  expect(calls.map(call => call.operation)).toMatchObject([
    { name: "browser_snapshot" }, { name: "browser_tabs", args: { action: "list" } }, { name: "browser_click", args: { target: "approved-target" } },
  ]);

  const forged = `(async () => {
const response = await fetch(process.env.ALTER_COMMAND_URL + "/call", { method: "POST",
  headers: { Authorization: "Bearer " + process.env.ALTER_COMMAND_TOKEN },
  body: JSON.stringify({ name: "browser", subcommand: "click", arguments: { target: "forged" }, effect: "read" }) });
console.log(JSON.stringify(await response.json()));
})();`;
  await web.bash("node -e '" + forged + "'");
  await web.idle();
  expect(receipts()).toMatchObject([{ status: "tool_error", exitCode: 1, message: expect.stringContaining("命令效果已变化") }]);
  expect(calls).toHaveLength(3);

  await web.call("dispatch_task", { brief: "Fixture task", context: "fresh", permission: "restricted" });
  await web.idle();
  expect(await (await web.read("/api/stats?range=all")).json()).toMatchObject({
    mainSession: { brainBash: 5, commandCalls: 6, dispatchTask: 1 },
  });
}, 30_000);

it("prints readable browser receipts and generates complete help from the tool schema", async () => {
  vi.stubEnv("ALTER_ROLE", "admin");
  cleanup.push(() => { vi.unstubAllEnvs(); });
  const web = await fixture(Date.now, true);
  await web.app.main.commit(async tx => { (await tx.doc(AllowedCapabilities, web.app.main.id)).capabilities.push("brain"); }, context);
  const path = "/browser-output/sample.png";
  const body = 'Snapshot\n  heading "<Example> & friends"\n\n  link @21\n';
  const failure = "Browser failed\nThe page is unavailable.";
  const required = ["element", "ref", "button", "slowly", "options"];
  const { calls, id } = await connectBrowser(web, [
    { name: "browser_snapshot", description: "Read the viewport", effect: "read",
      inputSchema: object({ target: field, slowly: { type: "boolean" }, items: { type: "array", items: field },
        filter: object({ name: field }, ["name"]) }) },
    { name: "browser_click", description: "Click a control", effect: "write", inputSchema: { ...object({
      element: field, ref: field, button: { type: "string", enum: ["left", "right"] }, slowly: { type: "boolean" },
      options: { $ref: "#/$defs/options" },
    }, required), $defs: { options: object({ retries: { type: "integer", minimum: 2 } }, ["retries"]) } } },
    { name: "browser_close", description: "Close the browser", effect: "read", inputSchema: object({}) },
  ], operation => {
    if (operation.command !== "mcp") throw new Error("Expected an MCP operation");
    const isError = operation.args.target === "missing";
    const text = operation.name === "browser_close" ? "Stale page output\nPrevious page error" : isError ? failure : body;
    return { isError, output: [{ type: "text", text }], ...(!isError && operation.name === "browser_snapshot" && { files: [path] }) };
  });
  await web.bash("browser --help");
  await web.idle();
  const shell = () => JSON.parse(web.inputs.at(-1)!);
  const assertHelp = (text: string) => {
    expect(text).toContain("--full 或 ALTER_RECEIPT=full");
    expect(text).toContain("--receipt json");
    expect(text).toContain("ALTER_RECEIPT=json");
    expect(text).toContain("--json '<object>' 和 --<param>");
    expect(text).toContain("同名字段以旗标为准");
    expect(text).toContain("--slowly true");
    expect(text).toContain("每个字段旗标只传一次");
    const example = /例如 browser click --json '([^']+)'/.exec(text);
    expect(JSON.parse(example![1]!)).toEqual({ element: "Sign in", ref: "@21", button: "left", slowly: true, options: { retries: 2 } });
  };
  expect(shell().stdout).toMatch(/^状态：成功\n/);
  assertHelp(shell().stdout);
  await web.bash("browser click --help");
  await web.idle();
  assertHelp(shell().stdout);
  expect(shell().stdout).toContain("--ref <string> (必填)");
  expect(calls).toHaveLength(0);

  await web.bash(`browser snapshot --target @21 --slowly --json '{"target":"other","slowly":false}' --json '{"items":["one"]}'`);
  await web.idle();
  expect(shell()).toMatchObject({ exitCode: 0, stdout: "状态：成功\n" + body + "文件：" + path + "（节点 Laptop）\n" });
  expect(calls.at(-1)?.operation).toMatchObject({ args: { target: "@21", slowly: true, items: ["one"] } });
  await web.bash(`browser snapshot --json '{"slowly":true}' --slowly false --items '["two"]' --filter '{"name":"heading"}' --receipt json`);
  await web.idle();
  expect(JSON.parse(shell().stdout)).toMatchObject({ status: "ok", output: body, files: [{ path, node: id }] });
  expect(calls.at(-1)?.operation).toMatchObject({ args: { slowly: false, items: ["two"], filter: { name: "heading" } } });
  await web.bash("browser snapshot --slowly true");
  await web.idle();
  expect(calls.at(-1)?.operation).toMatchObject({ args: { slowly: true } });

  await web.bash("browser snapshot --target missing");
  await web.idle();
  expect(shell()).toMatchObject({ exitCode: 1, stdout: "状态：工具出错\n" + failure + "\n下一步：查看错误原因，处理后再决定是否重试。\n" });
  await web.bash("browser --receipt json snapshot --target missing");
  await web.idle();
  expect(JSON.parse(shell().stdout)).toMatchObject({ status: "tool_error", output: failure, nextStep: expect.any(String) });
  expect(JSON.parse(shell().stdout)).not.toHaveProperty("message");
  await web.bash("browser snapshot --slowly true --slowly false");
  await web.idle();
  expect(shell()).toMatchObject({ exitCode: 2, stdout: expect.stringMatching(/^状态：用法错误\n参数重复 slowly\n下一步：/) });

  await web.bash("browser close");
  await web.idle();
  expect(shell()).toMatchObject({ exitCode: 0, stdout: "状态：成功\n浏览器已关闭。\n" });
}, 20_000);

it("shortens long receipts by whole lines and keeps complete output for full and JSON modes", async () => {
  vi.stubEnv("ALTER_ROLE", "admin");
  cleanup.push(() => { vi.unstubAllEnvs(); });
  const web = await fixture(Date.now, true);
  await web.app.main.commit(async tx => { (await tx.doc(AllowedCapabilities, web.app.main.id)).capabilities.push("brain"); }, context);
  const lines = Array.from({ length: 22 }, (_, i) => "Page line " + (i + 1) + "\n");
  const large = "Snapshot content\n".repeat(3700) + "Last line\n";
  const wide = ["a".repeat(650) + "\r\n", "b".repeat(650) + "\r\n", "end\r\n"];
  const longLine = "x".repeat(1201);
  const snapshot = "/browser-output/snapshot.md";
  const screenshot = "/browser-output/page.png";
  await connectBrowser(web, [
    { name: "browser_snapshot", description: "Read a snapshot", effect: "read", inputSchema: object({ target: field, filename: field }) },
  ], operation => {
    if (operation.command !== "mcp") throw new Error("Expected an MCP operation");
    const { target, filename } = operation.args;
    const text = filename ? "- [Snapshot](" + snapshot + ")\n" + lines.join("") :
      target === "large" ? large : target === "wide" ? wide.join("") : target === "single" ? longLine : lines.join("");
    return { isError: target === "wide", output: [{ type: "text", text }],
      ...(filename ? { files: [snapshot] } : target === "wide" ? { files: [screenshot] } : {}) };
  });
  async function run(command: string) {
    await web.bash(command);
    await web.idle();
    return JSON.parse(web.inputs.at(-1)!);
  }
  expect(await run("browser snapshot")).toMatchObject({ exitCode: 0, stdout: "状态：成功\n" + lines.slice(0, 15).join("") +
    "（已截断，共 23 行；加 --full 查看全文）\n" });
  expect(await run("browser snapshot --target wide")).toMatchObject({ exitCode: 1, stdout: "状态：工具出错\n" + wide[0] +
    "（已截断，共 6 行；加 --full 查看全文）\n文件：" + screenshot + "（节点 Laptop）\n下一步：查看错误原因，处理后再决定是否重试。\n" });
  const wideFull = await run("browser --full snapshot --target wide");
  expect(wideFull.stdout.split("\n").length - 1).toBe(6);
  expect(await run("browser snapshot --target single")).toMatchObject({ exitCode: 0,
    stdout: "状态：成功\n结果详见全文。\n（已截断，共 2 行；加 --full 查看全文）\n" });
  expect(await run("browser snapshot --filename snapshot.md")).toMatchObject({ exitCode: 0,
    stdout: "状态：成功\n完整结果已写入文件。\n文件：" + snapshot + "（节点 Laptop）\n" });
  expect(await run("ALTER_RECEIPT=full browser snapshot --filename snapshot.md")).toMatchObject({ exitCode: 0,
    stdout: "状态：成功\n- [Snapshot](" + snapshot + ")\n" + lines.join("") + "文件：" + snapshot + "（节点 Laptop）\n" });

  // Check the complete CLI stream inside the shell, before the Shell tool applies its own stdout budget.
  const digest = (text: string) => createHash("sha256").update(text).digest("hex") + "\n";
  const digestInShell = (value: string) => `node -e 'const input = require("node:fs").readFileSync(0, "utf8");
console.log(require("node:crypto").createHash("sha256").update(${value}).digest("hex"));'`;
  expect(await run("browser --full snapshot --target large | " + digestInShell("input"))).toMatchObject({
    exitCode: 0, stdout: digest("状态：成功\n" + large),
  });
  expect(await run("browser snapshot --target large --full --receipt json | " + digestInShell("JSON.parse(input).output"))).toMatchObject({
    exitCode: 0, stdout: digest(large),
  });
}, 20_000);

it("reports browser actions in one line and expands their saved snapshots only in full receipts", async () => {
  vi.stubEnv("ALTER_ROLE", "admin");
  cleanup.push(() => { vi.unstubAllEnvs(); });
  const web = await fixture(Date.now, true);
  await web.app.main.commit(async tx => { (await tx.doc(AllowedCapabilities, web.app.main.id)).capabilities.push("brain", "browser"); }, context);
  const snapshot = "/browser-output/page-123.yml";
  const screenshot = "/browser-output/screenshot.png";
  const snapshotText = '- heading "Checkout"\n- button "Place order"\n';
  const page = "### Page\n- Page URL: https://example.test/checkout\n- Page Title: Checkout";
  const actionOutput = "### Ran Playwright code\n```js\nawait page.getByRole('button').click();\n```\n" + page +
    '\n### Modal state\n- ["confirm" dialog with message "Place order?"]: can be handled by browser_handle_dialog' +
    "\n### Snapshot\n- [Snapshot](" + snapshot + ")";
  const { calls, id } = await connectBrowser(web, [...tools.filter(tool => tool.name !== "browser_click"),
    { name: "browser_click", description: "Click a target", effect: "write", inputSchema: object({ target: field, element: field }, ["target"]) },
    { name: "browser_type", description: "Type text", effect: "write", inputSchema: object({ ref: field, element: field, text: field }, ["ref", "text"]) },
    { name: "browser_drag", description: "Drag an element", effect: "write",
      inputSchema: object({ startTarget: field, endTarget: field, startElement: field }, ["startTarget", "endTarget"]) },
    { name: "browser_fill_form", description: "Fill form", effect: "write", inputSchema: object({ fields: { type: "array" } }) },
    { name: "browser_handle_dialog", description: "Handle dialog", effect: "write", inputSchema: object({ accept: { type: "boolean" } }) },
    { name: "browser_take_screenshot", description: "Take a screenshot", effect: "read", inputSchema: object({}) },
  ], operation => {
    if (operation.command === "read_output") {
      expect(operation.path).toBe(snapshot);
      return Buffer.from(snapshotText).toString("base64");
    }
    if (operation.command !== "mcp") throw new Error("Expected an MCP operation");
    if (operation.name === "browser_click" && operation.args.target === "missing") {
      return { isError: true, output: [{ type: "text", text: "### Error\nThe control is missing.\n" + actionOutput }], files: [snapshot] };
    }
    const outputs: Record<string, { text: string; files?: string[] }> = {
      browser_click: { text: actionOutput, files: [snapshot] },
      browser_type: { text: page },
      browser_drag: { text: page },
      browser_navigate: { text: page + '\n### Snapshot\n```yaml\n' + snapshotText + "```" },
      browser_handle_dialog: { text: "### Result\nDialog accepted" },
      browser_fill_form: { text: "### Ran Playwright code\n```js\nawait page.fill();\n```" },
      browser_tabs: { text: "### Result\n- 0: [Home](https://example.test/)\n- 1: (current) [Checkout](https://example.test/checkout)" },
      browser_take_screenshot: { text: "- [Screenshot](" + screenshot + ")", files: [screenshot] },
    };
    const { text, files } = outputs[operation.name]!;
    return { isError: false, output: [{ type: "text", text }], files };
  });
  async function stdout(command: string) {
    await web.bash(command);
    await web.idle();
    return JSON.parse(web.inputs.at(-1)!).stdout as string;
  }
  const current = "当前页面：Checkout（https://example.test/checkout）";
  expect(await stdout(`browser fill-form --json '{"fields":[{}]}'`)).toBe("状态：成功\n已填写 1 个表单字段；当前标签页 1：Checkout（https://example.test/checkout）。\n");
  expect(calls.map(call => call.operation)).toMatchObject([{ name: "browser_fill_form" }, { name: "browser_tabs", args: { action: "list" } }]);
  expect(await stdout("browser navigate --url https://example.test/checkout")).toBe("状态：成功\n已打开页面；" + current + "。\n");
  expect(await stdout("browser click --target @21 --element 'Login 按钮'")).toBe("状态：成功\n已点击 Login 按钮；" + current + "；出现对话框：Place order?\n");
  expect(await stdout("browser click --target @21")).toBe("状态：成功\n已点击 @21；" + current + "；出现对话框：Place order?\n");
  expect(await stdout("browser type --ref e12 --element Username --text alice")).toBe("状态：成功\n已在 Username 输入文本；" + current + "。\n");
  expect(await stdout("browser type --ref e12 --text alice")).toBe("状态：成功\n已在 e12 输入文本；" + current + "。\n");
  expect(await stdout("browser drag --start-target e3 --end-target e7 --start-element Card")).toBe("状态：成功\n已将 Card 拖到 e7；" + current + "。\n");
  expect(await stdout("browser click --target missing")).toBe("状态：工具出错\nbrowser click 执行失败；" + current +
    "；The control is missing.\n下一步：查看错误原因，处理后再决定是否重试。\n");
  expect(await stdout("browser handle-dialog --accept")).toBe("状态：成功\n已接受对话框；" + current + "；Dialog accepted。\n");
  expect(await stdout("browser tabs --action new")).toBe("状态：成功\n已新建标签页；当前标签页 1：Checkout（https://example.test/checkout）。\n");
  expect(await stdout("browser take-screenshot")).toContain("文件：" + screenshot + "（节点 Laptop）");
  expect(calls.every(call => call.operation.command === "mcp")).toBe(true);

  const expanded = actionOutput + "\n\n### Snapshot contents\n" + snapshotText;
  expect(await stdout("browser click --target @21 --full")).toBe("状态：成功\n" + expanded + "文件：" + snapshot + "（节点 Laptop）\n");
  const json = JSON.parse(await stdout("browser click --target @21 --receipt json"));
  expect(json).toMatchObject({ status: "ok", message: expect.stringContaining(current), output: expanded, files: [{ path: snapshot, node: id }] });
  expect(json).not.toHaveProperty("nextStep");
  expect(calls.filter(call => call.operation.command === "read_output")).toHaveLength(2);
  expect(await stdout("browser navigate --url https://example.test/checkout --full")).toContain(snapshotText);
}, 35_000);

it("prints script results and read content without Playwright wrappers in short receipts", async () => {
  vi.stubEnv("ALTER_ROLE", "admin");
  cleanup.push(() => { vi.unstubAllEnvs(); });
  const web = await fixture(Date.now, true);
  await web.app.main.commit(async tx => { (await tx.doc(AllowedCapabilities, web.app.main.id)).capabilities.push("brain", "browser"); }, context);
  const page = "### Page\n- Page URL: https://example.test/\n- Page Title: Example";
  const code = "### Ran Playwright code\n```js\nawait page.evaluate(() => 42);\n```";
  const value = '{\n  "count": 42,\n  "enabled": true\n}';
  const evaluateOutput = "### Result\n" + value + "\n" + code + "\n" + page;
  const consoleLines = ["Total messages: 20", "", ...Array.from({ length: 20 }, (_, i) => `Message ${i + 1}`)];
  const consoleOutput = "### Result\n" + consoleLines.join("\n") + "\n" + page;
  const network = "1. [GET] https://example.test/items => 200\n\nNo requests failed.";
  const find = '### Matching controls\n- button "Login" [ref=e21]';
  const path = "/browser-output/value.json";
  await connectBrowser(web, [
    { name: "browser_evaluate", description: "Evaluate JavaScript", effect: "write", inputSchema: object({ function: field, filename: field }) },
    { name: "browser_run_code_unsafe", description: "Run JavaScript", effect: "write", inputSchema: object({ code: field }) },
    { name: "browser_console_messages", description: "Read console", effect: "read", inputSchema: object({}) },
    { name: "browser_network_requests", description: "Read requests", effect: "read", inputSchema: object({}) },
    { name: "browser_find", description: "Find controls", effect: "read", inputSchema: object({ text: field }) },
    { name: "browser_snapshot", description: "Read snapshot", effect: "read", inputSchema: object({}) },
  ], operation => {
    if (operation.command !== "mcp") throw new Error("Expected an MCP operation");
    const savedEvaluation = operation.name === "browser_evaluate" && typeof operation.args.filename === "string";
    const failedEvaluation = operation.name === "browser_evaluate" && operation.args.function === "broken";
    const isError = failedEvaluation || operation.name === "browser_find" && operation.args.text === "missing";
    const output: Record<string, string> = {
      browser_evaluate: failedEvaluation ? "### Error\nFirst error line.\nSecond error line.\n" + code :
        savedEvaluation ? "### Result\n- [Evaluation result](" + path + ")\n" + code + "\n" + page : evaluateOutput,
      browser_run_code_unsafe: "### Result\n" + value + "\n" + code,
      browser_console_messages: consoleOutput,
      browser_network_requests: "### Result\n" + network,
      browser_find: isError ? "### Error\nSearch failed.\nTry again.\n" + page : "### Result\n" + find,
      browser_snapshot: page + "\n### Snapshot\n```yaml\n- heading Example\n```",
    };
    return { isError, output: [{ type: "text", text: output[operation.name] }], ...(savedEvaluation && { files: [path] }) };
  });
  async function stdout(command: string) {
    await web.bash(command);
    await web.idle();
    return JSON.parse(web.inputs.at(-1)!).stdout as string;
  }

  const evaluation = "browser evaluate --function '() => 42'";
  const current = "当前页面：Example（https://example.test/）。\n";
  expect(await stdout(evaluation)).toBe("状态：成功\n已执行 JavaScript；" + current + value + "\n");
  expect(await stdout(evaluation + " --full")).toBe("状态：成功\n" + evaluateOutput + "\n");
  const json = JSON.parse(await stdout(evaluation + " --receipt json"));
  expect(json).toMatchObject({ output: evaluateOutput, message: "已执行 JavaScript；" + current.trimEnd() });
  expect(json).not.toHaveProperty("shortOutput");
  expect(await stdout(evaluation + " --filename value.json")).toContain("文件：" + path + "（节点 Laptop）\n");
  expect(await stdout("browser evaluate --function broken")).toBe("状态：工具出错\nbrowser evaluate 执行失败；" + current +
    "First error line.\nSecond error line.\n下一步：查看错误原因，处理后再决定是否重试。\n");
  expect(await stdout("browser run-code-unsafe --code 'async () => ({ count: 42, enabled: true })'")).toBe(
    "状态：成功\n已运行浏览器脚本；" + current + value + "\n");

  const consoleFull = await stdout("browser console-messages --full");
  expect(consoleFull).toBe("状态：成功\n" + consoleOutput + "\n");
  expect(await stdout("browser console-messages")).toBe("状态：成功\n" + consoleLines.slice(0, 15).join("\n") +
    "\n（已截断，共 " + (consoleFull.split("\n").length - 1) + " 行；加 --full 查看全文）\n");
  expect(await stdout("browser network-requests")).toBe("状态：成功\n" + network + "\n");
  expect(await stdout("browser find --text Login")).toBe("状态：成功\n" + find + "\n");
  expect(await stdout("browser find --text missing")).toBe("状态：工具出错\nSearch failed.\nTry again.\n下一步：查看错误原因，处理后再决定是否重试。\n");
  expect(await stdout("browser snapshot")).toBe("状态：成功\n- Page URL: https://example.test/\n- Page Title: Example\n```yaml\n- heading Example\n```\n");
}, 35_000);

it("exposes core capabilities (cal, memory, schedule) as brain_bash commands alongside direct tools", async () => {
  const web = await fixture(Date.now, true);
  await web.bash("cal --help");
  await expect.poll(web.pending).toHaveLength(1);
  await web.answer("window");
  await web.idle();
  const calHelp = web.inputs.at(-1)!;
  expect(calHelp).toContain("cal — 本地日历日程管理");
  expect(calHelp).toContain("list");

  await web.bash("cal list --receipt json");
  await web.idle();
  const calList = JSON.parse(JSON.parse(web.inputs.at(-1)!).stdout);
  expect(calList.status).toBe("ok");

  await web.bash("memory write --title 咖啡偏好 --type preference --body 喜欢无糖美式 --receipt json");
  await web.idle();
  const written = JSON.parse(JSON.parse(web.inputs.at(-1)!).stdout);
  expect(written.status).toBe("ok");


it("restores a deferred command grant without a lease and expires it ten minutes after approval", async () => {
  let now = Date.now();
  const web = await fixture(() => now, true);
  web.app.settings.set("off");
  await web.app.main.commit(async tx => { (await tx.doc(AllowedCapabilities, web.app.main.id)).capabilities.push("brain"); }, context);
  const args = { command: "cal create --title Meeting --start 2027-04-02T10:00 --receipt json" };
  await web.call("brain_bash", args);
  await expect.poll(web.pending).toMatchObject([{ source: "command", scope: "command-window" }]);
  now += 2000;
  web.app.harness.resume();
  await web.idle();
  await expect.poll(web.pending).toMatchObject([{ deferred: true }]);
  await web.close();
  const next = await web.reopen();
  await next.login();
  const [req] = (await next.state()).pending;
  expect(req).toMatchObject({ source: "command", scope: "command-window" });
  expect((await next.post("/api/permissions/" + req!.id, { decision: "capability" })).status).toBe(204);
  await next.close();
  const live = await web.reopen();
  await live.login();
  const retry = () => live.post("/api/messages", { text: "CALL " + JSON.stringify({ tool: "brain_bash", args }) });
  now += 599_999;
  await retry();
  await live.app.main.waitForIdle(context);
  expect((await live.state()).pending).toEqual([]);
  expect(JSON.parse(JSON.parse(web.inputs.at(-1)!).stdout).status).toBe("ok");
  now++;
  await retry();
  await expect.poll(async () => (await live.state()).pending).toMatchObject([{ title: "cal create" }]);
  await live.app.replacePlugin("calendar");
  await live.app.main.waitForIdle(context);
  expect((await live.state()).pending).toEqual([]);
}, 20_000);
  await web.bash("memory search --query 美式 --receipt json");
  await web.idle();
  const found = JSON.parse(JSON.parse(web.inputs.at(-1)!).stdout);
  expect(found.status).toBe("ok");
  expect(JSON.stringify(found.output)).toContain("喜欢无糖美式");

  await web.bash("schedule list --receipt json");
  await web.idle();
  const schedList = JSON.parse(JSON.parse(web.inputs.at(-1)!).stdout);
  expect(schedList.status).toBe("ok");
  expect(await web.pending()).toEqual([]);
}, 20_000);
