import type { Plugin, Status } from "@alter/plugin-sdk";
import { scopes, type FeishuAccount } from "./account.ts";
import type { FeishuConfig } from "./config.ts";
import type { FeishuPairing } from "./surface.ts";
import type { FeishuTransport } from "./transport.ts";

export function feishuGuide(redirectUri: string) {
  const tenant = ["im:message.p2p_msg:readonly", "im:message.group_at_msg:readonly", "im:message:send_as_bot", "im:message.reactions:write_only", "im:message:readonly", "im:resource"];
  return { permissionsJson: JSON.stringify({ scopes: { tenant, user: scopes } }, null, 2), redirectUri, eventsMode: "long-connection" as const,
    steps: ["创建企业自建应用并启用机器人，在设置页保存 App ID 和 App Secret。",
      "在权限管理中批量导入权限 JSON，并将下方回调地址登记到安全设置。",
      "为事件和回调选择长连接，订阅 im.message.receive_v1 和 card.action.trigger，发布应用版本。",
      "运行连接检查，在机器人私聊中发送配对码。", "点击连接飞书账号，完成用户身份授权，再次检查状态。已有账号在新增权限并发布版本后，需要重新连接飞书账号。"] };
}

export function checks(config:FeishuConfig,transport:FeishuTransport & {connection():string},pairing:()=>FeishuPairing,user:FeishuAccount):NonNullable<Plugin["check"]> {
  let credentialError: string | undefined = "尚未验证应用凭证。";
  return async (_ctx, probe = true): Promise<Status> => {
    if (probe) {
      const base = config.domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
      credentialError = await fetch(base + "/open-apis/auth/v3/tenant_access_token/internal", { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ app_id: config.appId, app_secret: config.appSecret }),
        signal: AbortSignal.timeout(12_000), redirect: "error" }).then(async response => {
        if (!response.ok) return "获取 tenant token 失败（HTTP " + response.status + "）。";
        const body = await response.json();
        if (body.code === 0 && typeof body.tenant_access_token === "string" && body.tenant_access_token) return;
        const code = typeof body.code === "number" ? "（错误码 " + body.code + "）" : "";
        return "飞书未签发 tenant token" + code + "，请核对应用凭证和服务区域。";
      }).catch(() => "无法取得飞书凭证验证响应，请检查网络后重试。");
    }
    const connection = transport.connection();
    const pair = pairing(), paired = pair.paired;
    const account = await user.status();
    const checks = [{ id: "credentials", label: "应用凭证有效", ok: !credentialError, ...(credentialError && { detail: credentialError }) },
      { id: "connection", label: "长连接已连上", ok: connection === "connected" },
      { id: "pairing", label: "机器人已配对", ok: paired, ...(!pair.paired && {detail:"在飞书里把配对码私聊发给机器人。",code:{value:pair.code,expiresAt:pair.expiresAt}}) }, { id: "account", label: "用户账号已授权", ok: account.connected,
        action:account.connected ? {label:"断开账号",route:"/account/disconnect",confirm:"断开后 Alter 不能再读取或发送你的飞书消息。确定断开？"} :
          {label:"连接飞书账号",href:"/oauth/start"}, detail: account.detail ?? account.name ?? (account.connected ? undefined : "授权 Alter 以你的身份读取和发送飞书消息，发送前都会先问你。") }];
    if (credentialError) return { state: "error", detail: credentialError, checks };
    if (connection !== "connected") return { state: connection === "failed" ? "error" : "connecting", detail: "飞书长连接尚未建立。", checks };
    return paired && account.connected ? { state: "ok", checks } : { state: "needs-config", detail: account.detail ?? "请完成机器人配对和用户账号授权。", checks };
  };
}
