import type { Status } from "@alter/plugin-sdk";
import { defaultClients, smtpTransport, withImap } from "./client.ts";
import { mailConfigFromEnv } from "./config.ts";
export function mailInstance(env: NodeJS.ProcessEnv, changed: () => void) {
  const config = mailConfigFromEnv(env)!;
  let imap = false;
  let smtp = false;
  return { connection(ok: boolean) {
    if (imap !== ok) { imap = ok; changed(); }
  }, async status(probe = true): Promise<Status> {
    if (probe) {
      const transport = smtpTransport(config, true);
      try {
        [imap, smtp] = await Promise.all([withImap(config, defaultClients, async () => true).catch(() => false),
          transport.verify().then(() => true, () => false)]);
      } finally { transport.close(); }
    }
    const checks = [{ id: "imap", label: "IMAP 登录", ok: imap }, { id: "smtp", label: "SMTP 可用", ok: smtp }];
    const failed = checks.filter(check => !check.ok);
    return { state: failed.length ? "error" : "ok", checks,
      ...(failed.length && { detail: failed.map(check => check.label).join("、") + "失败，请检查地址、端口和授权码。" }) };
  } };
}
