import {
  emptyPhoneAction, phoneActions, validPhonePage,
  type Effect, type PhoneOperation, type PhoneReceipt, type PhoneResource,
} from "@alter/node-protocol";

export type NodePluginInvoker = (nodeId: string, pluginId: string, toolName: string, args: unknown, options: {
  caller: "adapter"; effect: Effect; allowErroredPlugin?: boolean; timeoutMs?: number; unavailableMessage?: string; errorSuffix?: string;
}) => Promise<{ output: string; attachmentIds: string[] }>;

export type NodeErrorFactory = (status: number, message: string) => Error;

export async function queryNodePhone(invoke: NodePluginInvoker, fail: NodeErrorFactory, nodeId: string, resource: PhoneResource, query: Record<string, unknown>) {
  const { output: content } = await invoke(nodeId, "phone", `phone_${resource}`, query, {
    caller: "adapter", effect: "read", allowErroredPlugin: true, unavailableMessage: "状态：电话短信插件未启用或工具不可用。",
  });
  let page: unknown;
  try { page = JSON.parse(content); } catch { /* rejected below */ }
  if (!validPhonePage(page, resource)) throw fail(502, "节点返回无效的电话短信记录");
  return page;
}

export async function runNodePhoneAction(invoke: NodePluginInvoker, fail: NodeErrorFactory, nodeId: string, op: PhoneOperation, input: Record<string, unknown>): Promise<PhoneReceipt> {
  const { body, ...rest } = input;
  const toolName = phoneActions[op];
  const { output: message } = await invoke(nodeId, "phone", toolName, op === "sms" ? { ...rest, text: body } : input, {
    caller: "adapter", effect: "irreversible", allowErroredPlugin: true, unavailableMessage: "状态：电话短信插件未启用或工具不可用。",
    ...(op === "sms" && { errorSuffix: " 请先核对手机短信，勿自动重发。" }),
  });
  if (!message.trim()) throw fail(502, "操作结果未知，请检查手机，勿自动重试。");
  return { status: emptyPhoneAction(op) ? "ok" : "submitted", message };
}
