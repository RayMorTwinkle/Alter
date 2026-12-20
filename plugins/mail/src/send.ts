import { createHash, randomUUID } from "node:crypto";
import { context, conversationDoc, defineDocFamily, type ConversationId, type Cursor, type PluginHost, type ToolRegistration } from "@alter/core";
import { ImapFlow } from "imapflow";
import { hasCapability } from "imapflow/lib/tools.js";
import { append, compose, folderPath, imapConnection, uids, withImap, type MailClients, type MailConnection, type Message } from "./client.ts";
import type { MailConfig } from "./config.ts";

type Phase = "ready" | "sending" | "accepted" | "filed";
type Receipt = { messageId: string; address: string; to?: string; source?: string; created: number; phase: Phase; mimeHash?: string };
export const Sends = conversationDoc<{ namespace: string; receipts: Record<string, Receipt> }>("mail-sends",
  () => ({ namespace: "", receipts: {} }));
const SentChecks = defineDocFamily<{ migrated?: true; checks: Record<string, { conversation: ConversationId; key: string }> }, null>({
  kind: "alter.mail-sent-checks", version: 1, scope: "session", family: true,
  initial: () => ({ checks: {} }), checkpointWhen: () => false,
});
const day = 86_400_000;
export const mailAccount = (config: MailConfig) => JSON.stringify([config.imap.host.toLowerCase(), config.imap.port, config.address]);
const Drafts = defineDocFamily<{ intent?: { account: string; messageId: string; at: number; filed?: true } }, null>({
  kind: "alter.mail-draft", version: 1, scope: "session", family: true, initial: () => ({}), checkpointWhen: () => false,
});
export type SendAttempt = {
  messageId: string; created: number;
  phase?: Phase;
  legacyAccepted?: boolean;
  claim(to?: string, mimeHash?: string): Promise<Phase>;
  mark(phase: "accepted" | "filed"): Promise<void>;
};

export async function toolAttempt(config: MailConfig, to: string | undefined, api: Parameters<ToolRegistration["execute"]>[1],
  ctx: Parameters<ToolRegistration["execute"]>[2], source?: string): Promise<SendAttempt> {
  const key = String(api.taskId);
  const { messageId, created, phase, legacyAccepted } = await api.commit(async tx => {
    const doc = await tx.doc(Sends, api.conversationId);
    // Numeric pi task IDs can repeat in independent databases.
    doc.namespace ||= randomUUID();
    const receipt = doc.receipts[key] ??= {
      address: config.address, ...(to !== undefined && { to }), ...(source && { source }), created: api.now(), phase: "ready",
      messageId: `<alter.${doc.namespace}.${key}@${config.address.split("@")[1]}>`,
    };
    if (receipt.address !== config.address) throw new Error("Mail account changed during send recovery");
    if (receipt.source !== source) throw new Error("Source changed during send recovery");
    if (to !== undefined && receipt.to !== undefined && receipt.to !== to) throw new Error("Recipient changed during send recovery");
    if (receipt.phase === "ready" && to !== undefined) receipt.to ??= to;
    return { messageId: receipt.messageId, created: receipt.created, phase: receipt.phase,
      legacyAccepted: receipt.phase === "accepted" && !receipt.mimeHash };
  }, ctx);
  return {
    messageId, created, phase, legacyAccepted,
    claim: (recipients, mimeHash) => api.commit(async tx => {
      const receipt = (await tx.doc(Sends, api.conversationId)).receipts[key]!;
      if (recipients !== undefined && receipt.to !== undefined && receipt.to !== recipients) throw new Error("Recipient changed during send recovery");
      const phase = receipt.phase;
      if (phase === "accepted" && receipt.mimeHash && receipt.mimeHash !== mimeHash) {
        throw new Error(`SMTP accepted ${receipt.messageId}, but the MIME content changed. Restore the original body and files before retrying Sent filing.`);
      }
      if (phase === "ready") {
        if (mimeHash !== undefined) receipt.mimeHash = mimeHash;
        if (recipients !== undefined) receipt.to = recipients;
        receipt.phase = "sending";
      }
      const checks = await tx.doc(SentChecks, mailAccount(config), null);
      checks.checks[messageId] = { conversation: api.conversationId, key };
      return phase;
    }, ctx),
    mark: phase => api.commit(async tx => {
      const receipt = (await tx.doc(Sends, api.conversationId)).receipts[key]!;
      if (receipt.phase !== "filed") receipt.phase = phase;
    }, ctx),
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
    api: Parameters<ToolRegistration["execute"]>[1], ctx: Parameters<ToolRegistration["execute"]>[2]) {
  const account = mailAccount(config);
  const key = String(api.taskId);
  const draft = await api.commit(async tx => {
    const doc = await tx.doc(Drafts, key, null);
    return { ...(doc.intent ??= { account, at: api.now(), messageId: `<alter.draft.${randomUUID()}@${config.address.split("@")[1]}>` }) };
  }, ctx);
  if (draft.filed) return;
  if (draft.account !== account) throw new Error("Mail account changed during draft recovery");
  await withImap(config, clients, async client => {
    const path = folderPath(await client.list(), "Drafts");
    await client.mailboxOpen(path, { readOnly: true });
    if (!(await messageIdMatches(client, draft.messageId)).length) {
      await append(client, path, await compose(config, await prepare(), draft.messageId, new Date(draft.at)), ["\\Draft"]);
    }
    await api.commit(async tx => { (await tx.doc(Drafts, key, null)).intent!.filed = true; }, ctx);
  });
}

export async function startSentReconciliation(config: MailConfig, clients: MailClients, host: PluginHost) {
  const { main, snapshot } = host;
  if (!main || !snapshot) return async () => {};
  const account = mailAccount(config);
  const controller = new AbortController();
  const { signal } = controller;
  async function run() {
    const migrated = await main!.commit(async tx => (await tx.doc(SentChecks, account, null)).migrated, context);
    if (!migrated) {
      let cursor: Cursor | undefined;
      do {
        const page = await main!.commit(tx => tx.scanConversations({}, 100, cursor), context);
        const receipts = await Promise.all(page.items.map(async ({ id }) => [id, await snapshot!(Sends, id)] as const));
        await main!.commit(async tx => {
          const { checks } = await tx.doc(SentChecks, account, null);
          for (const [conversation, sends] of receipts) {
            for (const [key, row] of Object.entries(sends?.receipts ?? {})) {
              if (row.address === config.address && row.phase !== "ready") checks[row.messageId] ??= { conversation, key };
            }
          }
        }, context);
        cursor = page.next;
      } while (cursor && !signal.aborted);
      if (signal.aborted) return;
      await main!.commit(async tx => { (await tx.doc(SentChecks, account, null)).migrated = true; }, context);
    }
    const checks = await main!.commit(async tx => Object.entries((await tx.doc(SentChecks, account, null)).checks)
      .map(([messageId, { conversation, key }]) => ({ messageId, conversation, key })), context);
    if (!checks.length || signal.aborted) return;
    const client = imapConnection(config, clients);
    const close = () => client.close();
    signal.addEventListener("abort", close, { once: true });
    try {
      await client.connect();
      const folders = await client.list();
      const sent = folderPath(folders, "Sent");
      const supports = (cap: string) => client instanceof ImapFlow ? hasCapability(client, cap) : client.capabilities.has(cap);
      const canDelete = supports("UIDPLUS");
      const trash = supports("MOVE") && folders.find(folder => folder.path !== sent &&
        (folder.specialUse?.toLowerCase() === "\\trash" || [...folder.flags].some(flag => flag.toLowerCase() === "\\trash")));
      await client.mailboxOpen(sent, { readOnly: !canDelete && !trash });
      for (const { messageId, conversation, key } of checks) {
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
        await main!.commit(async tx => {
          const receipt = (await tx.doc(Sends, conversation)).receipts[key];
          if (receipt && receipt.messageId === messageId && keep && receipt.phase !== "ready") receipt.phase = "filed";
          // Recheck recent sends for automatic Sent copies that show up late.
          if (!receipt || (receipt.phase === "filed" && receipt.created < Date.now() - 7 * day)) {
            delete (await tx.doc(SentChecks, account, null)).checks[messageId];
          }
        }, context);
      }
    } finally {
      signal.removeEventListener("abort", close);
      close();
    }
  }
  const reconcile = () => run().catch(() => { if (!signal.aborted) console.warn("Alter mail Sent reconciliation will retry"); });
  let work = reconcile();
  await work;
  const timer = setInterval(() => { work = work.then(reconcile); }, day).unref();
  return async () => { clearInterval(timer); controller.abort(); await work; };
}

export async function send(config: MailConfig, clients: MailClients, client: MailConnection, prepare: Message | ((legacyAccepted: boolean) => Promise<Message>), attempt: SendAttempt) {
  const { messageId } = attempt;
  if (attempt.phase === "filed") return messageId;
  const sent = folderPath(await client.list(), "Sent");
  await client.mailboxOpen(sent, { readOnly: true });
  if (!await inSent(client, messageId)) {
    if (attempt.phase === "sending") throw new Error(`Delivery uncertain for ${messageId}. Check delivery before sending again.`);
    const message = typeof prepare === "function" ? await prepare(attempt.legacyAccepted === true) : prepare;
    if (typeof prepare === "function") await client.mailboxOpen(sent, { readOnly: true });
    const raw = await compose(config, message, messageId, new Date(attempt.created));
    const recipients = [message.to, message.cc ?? []].flat();
    const phase = await attempt.claim(recipients.join(","), createHash("sha256").update(raw).digest("hex"));
    if (phase === "filed") return messageId;
    if (phase === "sending") throw new Error(`Delivery uncertain for ${messageId}. Check delivery before sending again.`);
    if (phase === "ready") {
      try {
        await clients.smtp(config, recipients.length === 1 ? recipients[0]! : recipients, raw);
      } catch (cause) {
        throw new Error(`SMTP did not confirm delivery of ${messageId}. Check delivery before sending again.`, { cause });
      }
      await attempt.mark("accepted");
    }
    try {
      if (!await inSent(client, messageId)) await append(client, sent, raw, ["\\Seen"]);
    } catch (cause) {
      throw new Error(`SMTP accepted ${messageId}, but Sent filing is unconfirmed. Check Sent before any new send.`, { cause });
    }
  }
  await attempt.mark("filed");
  return messageId;
}
