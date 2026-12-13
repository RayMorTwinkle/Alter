import type { IncomingMessage, ServerResponse } from "node:http";
import {
  emptyPhoneAction, parseBrowserManagement, parseBrowserRequest, parseBrowserSelection,
  validNodePluginId, validPhoneOperation, validPhoneQuery, validSettingsChange,
  type PhoneOperation, type PhoneResource,
} from "@alter/node-protocol";
import { validHarness, type AlterApp } from "@alter/core";
import { body, json, requestOrigin } from "./http.ts";
import { HttpError } from "./static.ts";

export function parseNodeAudioRoute(url: string | undefined) {
  const match = /^\/api\/nodes\/([\w-]+)\/phone\/audio\?answer=([01])$/.exec(url ?? "");
  return match && { nodeId: match[1]!, answer: match[2] === "1" };
}

export type NodeRouteContext = {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  method: string | undefined;
  mutation(status: number, value?: unknown): Promise<void>;
};

export function isBodylessNodeMutation(req: IncomingMessage, method: string | undefined, path: string) {
  const noBody = !req.headers["transfer-encoding"] && !Number(req.headers["content-length"]);
  if (!noBody || method !== "POST") return false;
  const nodeBrowser = /^\/api\/nodes\/([^/]+)\/browser\/(install|open-extension)$/.exec(path);
  if (nodeBrowser) return true;
  if (/^\/api\/nodes\/([^/]+)\/plugins\/([^/]+)\/tools\/([^/]+)$/.test(path)) return true;
  const phoneAction = /^\/api\/nodes\/([^/]+)\/phone\/(sms|call|hangup|answer|silence)$/.exec(path);
  return !!(phoneAction && emptyPhoneAction(phoneAction[2]!));
}

export async function handleNodeRoute(app: AlterApp, { req, res, path, method, mutation }: NodeRouteContext): Promise<boolean> {
  if (method === "GET" && path === "/api/nodes") {
    json(res, 200, await app.nodes.all());
    return true;
  }

  // Generic node plugin tool RPC: POST /api/nodes/:id/plugins/:pluginId/tools/:toolName
  const pluginRpc = method === "POST" && /^\/api\/nodes\/([^/]+)\/plugins\/([^/]+)\/tools\/([^/]+)$/.exec(path);
  if (pluginRpc) {
    if (req.headers.origin && req.headers.origin !== new URL(requestOrigin(req)).origin)
      throw new HttpError(403, "Cross-origin node plugin mutation");
    const [, nodeId, pluginId, toolName] = pluginRpc;
    if (!validNodePluginId(pluginId) || !toolName || toolName.length > 128)
      throw new HttpError(400, "Invalid node plugin tool");
    const input = await body(req, true);
    res.setHeader("Cache-Control", "no-store");
    const result = await app.nodes.invokePluginTool(nodeId!, pluginId, toolName, input, { caller: "user" });
    await mutation(200, result);
    return true;
  }

  // Phone UI adapter routes built on top of generic node plugin RPC.
  if (method === "GET" && /^\/api\/nodes\/[^/]+\/phone\/(sms|calls|contacts)$/.test(path)) {
    const parts = path.split("/");
    const resource = parts[5] as PhoneResource;
    const params = new URL(req.url!, "http://localhost").searchParams;
    const query: Record<string, unknown> = Object.create(null);
    for (const [key, value] of params) {
      if (Object.hasOwn(query, key)) throw new HttpError(400, "重复的筛选参数");
      query[key] = ["limit", "since", "before"].includes(key) ? (/^\d+$/.test(value) ? Number(value) : NaN) : value;
    }
    if (!validPhoneQuery(query, resource)) throw new HttpError(400, "无效的电话短信筛选参数");
    res.setHeader("Cache-Control", "no-store");
    json(res, 200, await app.nodes.phone(parts[3]!, resource, query));
    return true;
  }

  const phoneAction = method === "POST" && /^\/api\/nodes\/([^/]+)\/phone\/(sms|call|hangup|answer|silence)$/.exec(path);
  if (phoneAction) {
    if (req.headers.origin && req.headers.origin !== new URL(requestOrigin(req)).origin)
      throw new HttpError(403, "Cross-origin phone mutation");
    const op = phoneAction[2] as PhoneOperation;
    const input = await body(req, emptyPhoneAction(op));
    if (!validPhoneOperation(op, input)) throw new HttpError(400, "无效的电话短信操作参数");
    res.setHeader("Cache-Control", "no-store");
    json(res, 200, await app.nodes.phoneAction(phoneAction[1]!, op, input));
    return true;
  }

  const nodeSettings = method === "POST" && /^\/api\/nodes\/([^/]+)\/settings$/.exec(path);
  if (nodeSettings) {
    const input = await body(req);
    if (!validSettingsChange(input) || Object.keys(input).length !== 2)
      throw new HttpError(400, "请提供 item 和 value 或 action 其中之一");
    await app.nodes.applySettings(nodeSettings[1]!, input);
    await mutation(200, { ok: true });
    return true;
  }

  const nodeBrowser = /^\/api\/nodes\/([^/]+)\/browser(?:\/(install|open-extension))?$/.exec(path);
  const browserPost = method === "POST" && nodeBrowser?.[2];
  if (nodeBrowser && (browserPost || (!nodeBrowser[2] && (method === "GET" || method === "PUT")))) {
    const browser = app.capabilities.manifests.find(cap => cap.id === "browser");
    if (!browser || browser.runsOn === "server") throw new HttpError(403, "节点浏览器配置已停用");
    const node = nodeBrowser[1]!;
    if (method === "GET") {
      json(res, 200, await app.nodes.manageBrowser(node, { action: "detect" }));
      return true;
    }
    if (req.headers.origin && req.headers.origin !== new URL(requestOrigin(req)).origin)
      throw new HttpError(403, "Cross-origin browser mutation");
    if (browserPost === "install") {
      await mutation(200, await app.nodes.manageBrowser(node, { action: "install" }));
      return true;
    }
    if (browserPost === "open-extension") {
      const noBody = !req.headers["transfer-encoding"] && !Number(req.headers["content-length"]);
      const input = noBody ? {} : await body(req, true);
      const request = parseBrowserManagement({ action: "open_extension", browser: input.browser });
      if (!request || Object.keys(input).some(key => key !== "browser"))
        throw new HttpError(400, "请提供 detect 返回的浏览器 ID，或使用节点当前选择的浏览器。");
      await mutation(200, await app.nodes.manageBrowser(node, request));
      return true;
    }
    const input = await body(req);
    if (Object.keys(input).some(key => key !== "backend" && key !== "browser" && key !== "extensionToken"))
      throw new HttpError(400, "无效的浏览器设置");
    const { backend, browser: channel } = input;
    const selection = parseBrowserSelection({ backend, browser: channel });
    if (!selection) throw new HttpError(400, "请选择 ego、off，或为 existing、profile 提供 detect 返回的浏览器 ID");
    if (Object.hasOwn(input, "extensionToken")) {
      const request = parseBrowserRequest({ ...input, action: "configure" });
      if (!request) throw new HttpError(400, "扩展令牌必须是非空字符串或 null。");
      const origin = new URL(requestOrigin(req));
      if (origin.protocol !== "https:" && !["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname))
        throw new HttpError(403, "扩展令牌只能通过 HTTPS 或本机回环连接提交。");
      await mutation(200, await app.nodes.manageBrowser(node, request));
      return true;
    }
    const request = selection.backend === "existing" ? { action: "use_existing" as const, browser: selection.browser }
      : selection.backend === "profile" ? { action: "use_profile" as const, browser: selection.browser }
      : { action: selection.backend === "off" ? "use_off" as const : "use_ego" as const };
    await mutation(200, await app.nodes.manageBrowser(node, request));
    return true;
  }

  if (method === "GET" && /^\/api\/nodes\/[^/]+\/sessions$/.test(path)) {
    const query = new URL(req.url!, "http://localhost").searchParams;
    const harness = query.get("harness");
    if (!validHarness.check(harness)) throw new HttpError(400, "Invalid harness");
    json(res, 200, await app.nodes.sessions(path.split("/")[3]!, harness, query.get("cwd") ?? undefined));
    return true;
  }

  if (method === "POST" && path === "/api/nodes") {
    const { name } = await body(req);
    if (typeof name !== "string" || !name.trim() || name.length > 128 || /[\x00-\x1f\x7f]/.test(name)) throw new HttpError(400, "Invalid node name");
    const origin = URL.parse(req.headers.origin ?? `http://${req.headers.host}`);
    if (!origin || !["https:", "http:"].includes(origin.protocol)) throw new HttpError(400, "Invalid server origin");
    const created = await app.nodes.create(name.trim());
    if (!created) throw new HttpError(409, "Node name already exists");
    const sh = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
    const ps = (s: string) => "'" + s.replace(/['‘’‚‛]/g, c => "'" + c) + "'";
    const env = { ALTER_SERVER: origin.origin, ALTER_TOKEN: created.token, ALTER_NAME: name.trim() };
    await mutation(201, {
      ...created,
      installCommandPowerShell: Object.entries(env).map(([k, v]) => `$env:${k}=${ps(v)}; `).join("") + `irm ${ps(origin.origin + "/node/install.ps1")} | iex`,
      installCommandUnix: `curl -fsSL ${sh(origin.origin + "/node/install.sh")} | ` + Object.entries(env).map(([k, v]) => `${k}=${sh(v)} `).join("") + "sh",
    });
    return true;
  }

  if (method === "DELETE" && /^\/api\/nodes\/[^/]+$/.test(path)) {
    if (!await app.nodes.revoke(path.split("/")[3]!)) throw new HttpError(404, "Unknown node");
    res.writeHead(204).end();
    return true;
  }

  return false;
}
