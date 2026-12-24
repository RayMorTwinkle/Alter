import { createHash, randomUUID } from "node:crypto";
import type { MailState, Receipt } from "./state.ts";
import type { Context } from "@alter/plugin-sdk";
import { append, compose, folderPath, supports, imapConnection, uids, withImap, type MailClients, type MailConnection, type Message } from "./client.ts";
import type { MailConfig } from "./config.ts";

type Phase = Receipt["phase"];
const day = 86_400_000;
export const mailAccount = (config: MailConfig) => JSON.stringify([config.imap.host.toLowerCase(), config.imap.port, config.address]);
export type SendAttempt = {
  messageId: string; created: number;
  phase?: Phase;
  signal?: AbortSignal;
  claim(to?: string, mimeHash?: string): Promise<Phase>;
  mark(phase: "accepted" | "filed"): Promise<void>;
};

export async function toolAttempt(config: MailConfig, to: string | undefined, state: MailState,
  ctx: Context, source?: string): Promise<SendAttempt> {
  const key = ctx.callId, account = mailAccount(config);
  const { messageId, created, phase } = state.transaction(() => {
    const receipt: Receipt = state.get("send",key) ?? {
      account, address: config.address, to, source, created: ctx.now(), phase: "ready",
      messageId: `<alter.${randomUUID()}@${config.address.split("@")[1]}>`,
    };
    if (receipt.address !== config.address || receipt.account && receipt.account !== account)
      throw new Error("Mail account changed during send recovery");
    if (receipt.source !== source) throw new Error("Source changed during send recovery");
    if (to !== undefined && receipt.to !== undefined && receipt.to !== to) throw new Error("Recipient changed during send recovery");
    if (receipt.phase === "ready" && to !== undefined) receipt.to ??= to;
    state.put("send",key,receipt);
    return receipt;
  });
  return {
    messageId, created, phase, signal: ctx.signal,
    claim: async (recipients, mimeHash) => state.transaction(() => {
      ctx.signal.throwIfAborted();
      const receipt = state.get("send",key)!;
      if (recipients !== undefined && receipt.to !== undefined && receipt.to !== recipients) throw new Error("Recipient changed during send recovery");
      const phase = receipt.phase;
      if (phase === "accepted" && receipt.mimeHash !== mimeHash) {
        throw new Error(`SMTP accepted ${receipt.messageId}, but the MIME content changed. Restore the original body and files before retrying Sent filing.`);
      }
      if (phase === "ready") {
        if (mimeHash !== undefined) receipt.mimeHash = mimeHash;
        if (recipients !== undefined) receipt.to = recipients;
        receipt.phase = "sending";
      }
      state.put("send",key,receipt);
      state.put("check",JSON.stringify([account,messageId]),{account,messageId,key});
      return phase;
    }),
    mark: async phase => state.transaction(() => {
      const receipt = state.get("send",key)!;
      if (receipt.phase !== "filed") receipt.phase = phase;
      state.put("send",key,receipt);
    }),
  };
}

async function messageIdMatches(client: MailConnection, messageId: string) {
  const ids = await uids(client, { header: { "Message-ID": messageId } });
  const matches = [];
  // SEARCH HEADER is a substring match. Confirm exact envelope IDs before deleting or settling.
  for (let i = 0; i < ids.length; i += 50) {
    for (const row of await client.fetchAll(ids.slice(i, i + 50), { envelope: true, flags: true }, { uid: true })) {
      if (row.envelope?.messageId === messageId) matches.push(row);
    }
  }
  return matches;
}

export async function inSent(client: MailConnection, messageId: string) {
  return (await messageIdMatches(client, messageId)).length > 0;
}

export async function saveDraft(config: MailConfig, clients: MailClients, prepare: () => Promise<Message>,
    state: MailState, ctx: Context) {
  const account = mailAccount(config), key = ctx.callId;
  const draft = state.get("draft",key) ?? { account, at: ctx.now(), messageId: `<alter.draft.${randomUUID()}@${config.address.split("@")[1]}>` };
  state.put("draft",key,draft);
  if (draft.filed) return;
  if (draft.account !== account) throw new Error("Mail account changed during draft recovery");
  await withImap(config, clients, async client => {
    const path = folderPath(await client.list(), "Drafts");
    await client.mailboxOpen(path, { readOnly: true });
    if (!(await messageIdMatches(client, draft.messageId)).length) {
      const raw = await compose(config, await prepare(), draft.messageId, new Date(draft.at));
      ctx.signal.throwIfAborted();
      await append(client, path, raw, ["\\Draft"]);
    }
    state.put("draft",key,{...draft,filed:true});
  });
}

export function startSentReconciliation(config: MailConfig, clients: MailClients, state: MailState) {
  const account = mailAccount(config);
  const controller = new AbortController();
  const { signal } = controller;
  async function run() {
    const checks = state.all("check").filter(c => c.account === account);
    if (!checks.length || signal.aborted) return;
    const client = imapConnection(config, clients);
    const close = () => client.close();
    signal.addEventListener("abort", close, { once: true });
    try {
      await client.connect();
      const folders = await client.list();
      const sent = folderPath(folders, "Sent");
      const canDelete = supports(client, "UIDPLUS");
      const trash = supports(client, "MOVE") && folders.find(folder => folder.path !== sent &&
        (folder.specialUse?.toLowerCase() === "\\trash" || [...folder.flags].some(flag => flag.toLowerCase() === "\\trash")));
      await client.mailboxOpen(sent, { readOnly: !canDelete && !trash });
      for (const { messageId, key } of checks) {
        if (signal.aborted) return;
        const matches = (await messageIdMatches(client, messageId)).sort((a, b) => a.uid - b.uid);
        const keep = matches.find(row => !row.flags?.has("\\Deleted"));
        if (keep && matches.length > 1 && (canDelete || trash)) {
          const duplicates = matches.filter(row => row.uid !== keep.uid).map(row => row.uid);
          const removed = canDelete ? await client.messageDelete(duplicates, { uid: true }) :
            trash && await client.messageMove(duplicates, trash.path, { uid: true });
          if (!removed) {
            throw new Error("Could not remove duplicate Sent copies");
          }
        }
        state.transaction(() => {
          const receipt = state.get("send",key);
          if (receipt && receipt.messageId === messageId && keep && receipt.phase !== "ready")
            state.put("send",key,{...receipt,phase:"filed"});
          // Recheck recent sends for automatic Sent copies that show up late.
          if (!receipt || (receipt.phase === "filed" && receipt.created < Date.now() - 7 * day)) {
            state.removeCheck(account,messageId);
          }
        });
      }
    } finally {
      signal.removeEventListener("abort", close);
      close();
    }
  }
  const reconcile = () => run().catch(() => { if (!signal.aborted) console.warn("Alter mail Sent reconciliation will retry"); });
  let work = reconcile();
  const ready = work;
  const timer = setInterval(() => { work = work.then(reconcile); }, day).unref();
  return { ready, async stop() { clearInterval(timer); controller.abort(); await work; } };
}

export async function send(config: MailConfig, clients: MailClients, client: MailConnection, prepare: Message | (() => Promise<Message>), attempt: SendAttempt) {
  const { messageId, signal } = attempt;
  function uncertain() {
    return new Error(`Delivery uncertain for ${messageId}. Check delivery before sending again.`);
  }
  signal?.throwIfAborted();
  if (attempt.phase === "filed") return messageId;
  const sent = folderPath(await client.list(), "Sent");
  await client.mailboxOpen(sent, { readOnly: true });
  if (!await inSent(client, messageId)) {
    if (attempt.phase === "sending") throw uncertain();
    const message = typeof prepare === "function" ? await prepare() : prepare;
    if (typeof prepare === "function") await client.mailboxOpen(sent, { readOnly: true });
    const raw = await compose(config, message, messageId, new Date(attempt.created));
    const recipients = [message.to, message.cc ?? []].flat();
    const phase = await attempt.claim(recipients.join(","), createHash("sha256").update(raw).digest("hex"));
    if (signal?.aborted) throw uncertain();
    if (phase === "filed") return messageId;
    if (phase === "sending") throw uncertain();
    if (phase === "ready") {
      try {
        await clients.smtp(config, recipients.length === 1 ? recipients[0]! : recipients, raw, signal);
      } catch (cause) {
        if (signal?.aborted) throw uncertain();
        throw new Error(`SMTP did not confirm delivery of ${messageId}. Check delivery before sending again.`, { cause });
      }
      if (signal?.aborted) throw uncertain();
      await attempt.mark("accepted");
    }
    try {
      const filed = await inSent(client, messageId);
      if (signal?.aborted) throw uncertain();
      if (!filed) await append(client, sent, raw, ["\\Seen"]);
    } catch (cause) {
      if (signal?.aborted) throw uncertain();
      throw new Error(`SMTP accepted ${messageId}, but Sent filing is unconfirmed. Check Sent before any new send.`, { cause });
    }
  }
  if (signal?.aborted) throw uncertain();
  await attempt.mark("filed");
  return messageId;
}
