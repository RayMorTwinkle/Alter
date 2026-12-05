import { parseArgs } from "node:util";
import { readGatewaySecret } from "../packages/server/src/gateway-trust.ts";

try {
  const { values } = parseArgs({ options: { user: { type: "string" }, help: { type: "boolean" } } });
  if (values.help) {
    console.log("用法：node scripts/create-cloud-node.mjs [--user <用户 ID>]");
  } else {
    if (process.env.ALTER_RUNTIME !== "container") throw new Error("请在 Brain 容器内执行");
    const secret = readGatewaySecret(process.env);
    if (!secret) throw new Error("网关尚未初始化");
    const port = Number(process.env.ALTER_GATEWAY_PORT || 4300);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("网关端口无效");
    const reply = await fetch(`http://127.0.0.1:${port}/gateway/internal/cloud-node`, {
      method: "POST", signal: AbortSignal.timeout(35_000), redirect: "error",
      headers: { "X-Alter-Gateway-Secret": secret, "Content-Type": "application/json" },
      body: JSON.stringify({ userId: values.user }),
    });
    if (!reply.ok) throw new Error(`创建云端节点失败（HTTP ${reply.status}）`);
    const { nodeToken } = await reply.json();
    if (typeof nodeToken !== "string") throw new Error("网关没有返回节点 token");
    console.log(nodeToken);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
