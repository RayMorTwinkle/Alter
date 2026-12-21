import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AttachmentTooLarge, context, defineDocFamily, externalEventTitle, type Attachment, type ExternalEvent, type PluginHost, type WatchSource } from "@alter/core";
import { imapConnection, uids, withImap, type MailClients } from "./client.ts";
import type { MailConfig } from "./config.ts";
import type { FetchMessageObject } from "imapflow";
import { receiveMailAttachment } from "./attachment.ts";
import { parts, read, summary } from "./read.ts";
import { mailAccount, SentChecks } from "./send.ts";

const day = 86_400_000;
type Cursor = { validity: string; lastUid: number; backfill?: { since: number; through: number }; seen: Record<string, number> };
const InboxCursor = defineDocFamily<Cursor, null>({ kind: "alter.mail-inbox-cursor", version: 1, scope: "session", family: true,
  initial: () => ({ validity: "", lastUid: 0, seen: {} }), checkpointWhen: () => false });

function identity(row: FetchMessageObject) {
  const id = row.envelope?.messageId?.trim();
  return createHash("sha256").update(id || JSON.stringify([receivedAt(row), row.envelope])).digest("hex");
}

function receivedAt(row: FetchMessageObject) {
  if (!row.internalDate) return;
  const ms = new Date(row.internalDate).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

function mailEvent(row: FetchMessageObject, validity: bigint, at: number): ExternalEvent {
  const { from, subject } = summary(row);
  const sender = row.envelope?.from?.[0];
  const title = externalEventTitle("邮件", subject);
  return { source: "mail", kind: "new-message", summary: `${from} — ${subject}`, ref: `INBOX/${validity}/${row.uid}`,
    at, untrusted: true, ...(title && { title }),
    ...(sender?.address && { contact: sender.address }), ...(sender?.name && { contactName: sender.name }) };
}

export function mailWatchSource(config: MailConfig, clients: MailClients): WatchSource {
  function validate(chatId?: string) {
    if (chatId !== undefined) throw new Error("邮件盯梢不支持 chatId，请使用 contact");
  }
  return {
    async authorize({ chatId }) {
      validate(chatId);
      try { await withImap(config, clients, client => client.mailboxOpen("INBOX", { readOnly: true })); }
      catch { throw new Error("无法读取收件箱，请检查 IMAP 连接和授权"); }
    },
    async poll({ chatId, contact }, since, until) {
      validate(chatId);
      return withImap(config, clients, async client => {
        const box = await client.mailboxOpen("INBOX", { readOnly: true });
        const ids = await uids(client, { since: new Date(since - 86_400_000) });
        const events: ExternalEvent[] = [];
        for (let i = 0; i < ids.length; i += 100) {
          for (const row of await client.fetchAll(ids.slice(i, i + 100), { envelope: true, internalDate: true }, { uid: true })) {
            const at = receivedAt(row);
            if (at === undefined) throw new Error("IMAP 未返回收件时间");
            const event = mailEvent(row, box.uidValidity, at);
            if (event.at < since || event.at >= until || (contact && ![event.contact, event.contactName].some(v => v?.toLowerCase() === contact.toLowerCase()))) continue;
            event.text = event.summary + "\n" + (await read(client, row.uid)).text;
            events.push(event);
          }
        }
        return events;
      });
    },
  };
}

// Servers without IDLE (163) get a search every pollMs instead of push wake-ups.
export async function watchInbox(config: MailConfig, clients: MailClients, host: PluginHost, pollMs = 60_000, connection?: (ok: boolean) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let connected!: () => void;
  const ready = new Promise<void>(resolve => { connected = resolve; });
  const account = mailAccount(config);
  const local: Cursor = { validity: "", lastUid: 0, seen: {} };
  const changeCursor = <T>(change: (cursor: Cursor) => T) => host.main
    ? host.main.commit(async tx => change(await tx.doc(InboxCursor, account, null)), context)
    : Promise.resolve(change(local));
  const readCursor = () => changeCursor(({ backfill, ...value }) => ({ ...value, seen: { ...value.seen },
    ...(backfill && { backfill: { ...backfill } }) }));
  let pending: { ref: string; nextPart: number; files: Attachment[]; rejected: number } | undefined;

  async function run() {
    let backoff = 1000;
    while (!signal.aborted) {
      const client = imapConnection(config, clients);
      let closed = false;
      let dirty = true;
      let wake: (() => void) | undefined;
      const changed = () => { dirty = true; wake?.(); };
      const dropped = () => { closed = true; changed(); };
      const stop = () => { dropped(); client.close(); };
      client.on("close", dropped);
      client.on("exists", changed);
      signal.addEventListener("abort", stop, { once: true });
      let poll: NodeJS.Timeout | undefined;
      try {
        await client.connect();
        const box = await client.mailboxOpen("INBOX", { readOnly: true });
        const validity = String(box.uidValidity);
        let cursor = await readCursor();
        if (cursor.validity !== validity) {
          pending = undefined;
          const through = box.uidNext !== undefined ? box.uidNext - 1 : (await uids(client, { all: true })).reduce((max, id) => Math.max(max, id), 0);
          const since = Date.now() - day;
          await changeCursor(state => {
            if (state.validity) {
              state.backfill = { since, through };
              state.lastUid = 0;
            } else state.lastUid = through;
            state.validity = validity;
          });
          cursor = await readCursor();
        }
        if (!client.capabilities.has("IDLE")) poll = setInterval(changed, pollMs);
        connection?.(true);
        connected();
        // ImapFlow automatically enters IDLE when the command queue is empty. An
        // EXISTS count is only a wake-up: UIDs survive expunges and reconnects.
        while (!closed && !signal.aborted) {
          if (!dirty) await new Promise<void>(resolve => { wake = resolve; });
          if (closed || signal.aborted) break;
          dirty = false;
          // IMAP ranges are reversible: "next:*" can return the previous last UID.
          const { backfill } = cursor;
          const next = cursor.lastUid + 1;
          const ids = next > 0xffff_ffff || (backfill && next > backfill.through) ? [] :
            (await uids(client, backfill ? { uid: `${next}:${backfill.through}`, since: new Date(backfill.since - day) } : { uid: `${next}:*` }))
              .filter(uid => uid >= next && (!backfill || uid <= backfill.through)).sort((a, b) => a - b);
          for (let offset = 0; offset < ids.length; offset += 50) {
            const rows = await client.fetchAll(ids.slice(offset, offset + 50), { envelope: true, internalDate: true, ...(host.attachments && { bodyStructure: true }) }, { uid: true });
            for (const row of rows.sort((a, b) => a.uid - b.uid)) {
              if (signal.aborted) return;
              const at = receivedAt(row);
              const key = identity(row);
              const seen = Date.now();
              const recent = seen - 2 * day;
              if (row.uid <= cursor.lastUid) continue;
              if ((backfill && (at === undefined || at < backfill.since)) || (cursor.seen[key] ?? 0) >= recent) {
                await changeCursor(state => { state.lastUid = row.uid; });
                cursor.lastUid = row.uid;
                continue;
              }
              const event = mailEvent(row, box.uidValidity, at ?? Date.now());
              if (await host.watching?.(event)) {
                try { event.text = event.summary + "\n" + (await read(client, row.uid)).text; }
                catch { console.warn("Alter mail watch could not read body for", event.ref); }
              }
              const messageId = row.envelope?.messageId?.trim();
              const ownDelivery = messageId && row.envelope?.from?.length === 1 &&
                row.envelope.from[0]?.address?.toLowerCase() === config.address.toLowerCase() &&
                await host.main?.commit(async tx => Object.hasOwn((await tx.doc(SentChecks, account, null)).checks, messageId), context);
              if (host.attachments && host.receivedAttachments && !ownDelivery) {
                if (pending?.ref !== event.ref) pending = { ref: event.ref, nextPart: 0, files: [], rejected: 0 };
                const batch = pending;
                for (const item of parts(row.bodyStructure).attachments.slice(batch.nextPart)) {
                  if (signal.aborted) return;
                  try { batch.files.push(await receiveMailAttachment(host.attachments, client, row.uid, item, event.at)); }
                  catch (error) {
                    if (error instanceof AttachmentTooLarge) batch.rejected++;
                    else throw error;
                  }
                  batch.nextPart++;
                }
                if (batch.files.length || batch.rejected) await host.receivedAttachments("mail",
                  JSON.stringify([account, key]), batch.files, batch.rejected, event.summary);
              }
              function advance(state: Cursor) {
                if (state.validity !== validity || state.lastUid >= row.uid) return false;
                const duplicate = (state.seen[key] ?? 0) >= recent;
                state.lastUid = row.uid;
                for (const [id, at] of Object.entries(state.seen)) if (at < recent) delete state.seen[id];
                state.seen[key] = seen;
                return !duplicate;
              }
              if (host.main) await host.emit(event, async tx => advance(await tx.doc(InboxCursor, account, null)));
              else { await host.emit(event); advance(local); }
              advance(cursor);
              pending = undefined;
            }
          }
          if (backfill) {
            await changeCursor(state => { state.lastUid = backfill.through; delete state.backfill; });
            cursor.lastUid = backfill.through;
            delete cursor.backfill;
            dirty = true;
          }
          backoff = 1000;
        }
      } catch (error) {
        if (!signal.aborted) console.warn("Alter mail INBOX watch interrupted:", error instanceof Error ? error.message : "IMAP error");
      } finally {
        connection?.(false);
        clearInterval(poll);
        connected();
        signal.removeEventListener("abort", stop);
        client.off("exists", changed);
        client.off("close", dropped);
        client.close();
      }
      if (!signal.aborted) {
        await delay(backoff, undefined, { signal });
        backoff = Math.min(60_000, backoff * 2);
      }
    }
  }
  const running = run().catch(error => { if (!signal.aborted) throw error; });
  await Promise.race([ready, running]);
  return async () => { controller.abort(); await running; };
}
