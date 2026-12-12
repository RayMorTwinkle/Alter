import { join } from "node:path";
import { createPluginCommand, dataDirectory, defineTool, reply, schema, withStrictToolArguments, type AlterPlugin, type AttachmentStore } from "@alter/core";
import { composeBody, type BodyArgs } from "./compose-body.ts";
import { saveAttachment } from "./attachment.ts";
import { defaultClients, withImap, type MailClients, type Message } from "./client.ts";
import { validAddress, type MailConfig } from "./config.ts";
import { contacts, folders, mark, move } from "./mailbox.ts";
import { external, ownSent, read } from "./read.ts";
import { search } from "./search.ts";
import { saveDraft, send, startSentReconciliation, toolAttempt } from "./send.ts";
import { forwardMessage, replyMessage, replyRecipients } from "./thread.ts";
import { mailWatchSource, watchInbox } from "./watch.ts";

export { mailConfigFromEnv, type MailConfig } from "./config.ts";
export type { MailClients, MailConnection } from "./client.ts";

const { arr, bool, int, obj, opt, str } = schema;
const body = {
  text: opt(str({ description: "Body in Markdown" })),
  html: opt(str({ description: "Full HTML body, takes precedence over text. Scripts and interactive elements are removed." })),
  attachments: opt(arr(str({ minLength: 1 }), { uniqueItems: true, description: "Local file paths inside the workspace" })),
};
const message = obj({ to: str({ description: "One recipient email address" }), subject: str(), ...body });
const requireBody = ({ text, html }: BodyArgs) => text === undefined && html === undefined ? 'provide "text" or "html"' : undefined;
const folder = opt(str({ minLength: 1, description: "Mailbox path from mail_folders. Defaults to INBOX." }));
const uid = int({ minimum: 1, maximum: 4294967295 });
const ids = arr(uid, { minItems: 1, uniqueItems: true });
const limit = opt(int({ minimum: 1, maximum: 100, description: "Default 20" }));
const date = opt(str({ description: "YYYY-MM-DD" }));
export function createMailPlugin(config: MailConfig, clients: MailClients = defaultClients, connection?: (ok: boolean) => void): AlterPlugin {
  let attachments: AttachmentStore | undefined;
  function render(args: BodyArgs, legacyAccepted: boolean, original?: Pick<Message, "text" | "attachments">) {
    // A pre-upgrade send awaiting IMAP filing already reached SMTP as plain text.
    if (legacyAccepted) return { ...original, text: [args.text, original?.text].filter(value => value).join("\n\n") };
    return composeBody(args, attachments, original);
  }
  const plugin: AlterPlugin = {
    capability: { id: "mail", mainLeasable: true, actions: [
      { name: "folders", effect: "read" }, { name: "search", effect: "read" }, { name: "read", effect: "read" },
      { name: "attachment", effect: "read" }, { name: "contacts", effect: "read" },
      { name: "draft", effect: "write" }, { name: "send", effect: "write" }, { name: "reply", effect: "write" },
      { name: "forward", effect: "write" }, { name: "mark", effect: "write" }, { name: "move", effect: "write" },
    ] },
    async fileDelivery(file, recipient, api, ctx) {
      const to = recipient ?? config.address;
      if (!validAddress(to)) throw new Error("Expected a valid recipient email address");
      const attempt = await toolAttempt(config, to, api, ctx);
      await withImap(config, clients, client => send(config, clients, client, {
        to, subject: file.name, text: "Alter 附件", attachments: [{ filename: file.name, contentType: file.type, content: file.content }],
      }, attempt));
    },
    async describe({ tool, arguments: args }) {
      const { to } = args;
      if (tool === "mail_reply" && typeof args.uid === "number") {
        const uid = args.uid;
        return withImap(config, clients, async client => {
          await client.mailboxOpen(typeof args.folder === "string" ? args.folder : "INBOX", { readOnly: true });
          const msg = await client.fetchOne(uid, { envelope: true }, { uid: true });
          if (!msg || !msg.envelope) return;
          const targets = replyRecipients(msg.envelope, config.address, args.reply_all === true);
          return { to: [...targets.to, ...targets.cc].join(", ") };
        });
      }
      if (tool === "mail_forward" && Array.isArray(to) && to.length && to.every(v => typeof v === "string" && validAddress(v))) return { to: to.join(", ") };
      if ((tool !== "mail_send" && tool !== "mail_draft") || typeof to !== "string" || !validAddress(to)) return;
      const at = to.indexOf("@");
      return { to: to.slice(0, at + 1) + to.slice(at + 1).toLowerCase() };
    },
    tools: [
      defineTool({
        name: "mail_folders", description: "List mailbox paths, special uses, total and unread counts.", replay: "safe", parameters: obj({}),
        execute: () => withImap(config, clients, async client => external(await folders(client), "No folders")),
      }),
      defineTool({
        name: "mail_search", description: "Find messages in a folder, newest UID first. Combine address, subject, full-text, date, flag and attachment filters. since is inclusive, before exclusive.", replay: "safe",
        parameters: obj({ folder, from: opt(str()), to: opt(str()), subject: opt(str()), text: opt(str()), since: date, before: date,
          unseen: opt(bool()), flagged: opt(bool()), has_attachment: opt(bool()), limit }),
        execute: args => withImap(config, clients, async client => external(await search(client, args))),
      }),
      defineTool({
        name: "mail_read", description: "Read headers, thread IDs, body text and numbered attachments by folder and UID.", replay: "safe",
        parameters: obj({ folder, uid }),
        execute: args => withImap(config, clients, async client => external([await read(client, args.uid, args.folder)])),
      }),
      defineTool({
        name: "mail_attachment", description: "Download one attachment by its 1-based index from mail_read. Returns the local path, MIME type and byte size.",
        parameters: obj({ folder, uid, index: int({ minimum: 1 }) }), replay: "safe",
        execute: args => withImap(config, clients, async client => external([await saveAttachment(client,
          config.dataDir ?? join(dataDirectory(), "mail"), config.address, args.folder ?? "INBOX", args.uid, args.index, attachments)])),
      }),
      defineTool({
        name: "mail_contacts", description: "Find correspondents by name or address in the latest 1,500 messages per folder in INBOX and Sent, most frequent first.",
        parameters: obj({ query: opt(str()), limit }), replay: "safe",
        execute: args => withImap(config, clients, async client => external(await contacts(client, config.address, args.query, args.limit), "No matching contacts")),
      }),
      withStrictToolArguments(defineTool({
        name: "mail_draft", description: "Save a draft with an HTML body and a plain-text fallback. Local images in the body are embedded.",
        parameters: message, replay: "safe",
        async execute(args, api, ctx) {
          await saveDraft(config, clients, async () => ({ to: args.to, subject: args.subject, ...await composeBody(args, attachments) }), api, ctx);
          return reply("Draft saved");
        },
      }), requireBody),
      withStrictToolArguments(defineTool({
        name: "mail_send", description: "Send Markdown or HTML mail and return its Message-ID. Local images are embedded. Each new call is a new send. Report uncertain delivery to the user.",
        parameters: message, replay: "safe",
        execute: (args, api, ctx) => withImap(config, clients, async client =>
          reply(await send(config, clients, client, async legacy => ({ to: args.to, subject: args.subject, ...await render(args, legacy) }),
            await toolAttempt(config, args.to, api, ctx)))),
      }), requireBody),
      withStrictToolArguments(defineTool({
        name: "mail_reply", description: "Send a threaded Markdown or HTML reply to Reply-To or the sender. reply_all also includes original To and Cc, excluding yourself.",
        parameters: obj({ folder, uid, ...body, reply_all: opt(bool()) }), replay: "safe",
        execute: (args, api, ctx) => withImap(config, clients, async client => reply(await send(config, clients, client,
          async legacy => ({ ...await replyMessage(client, config.address, args), ...await render(args, legacy) }),
          await toolAttempt(config, undefined, api, ctx, JSON.stringify(["reply", args.folder ?? "INBOX", args.uid, args.reply_all ?? false]))))),
      }), requireBody),
      withStrictToolArguments(defineTool({
        name: "mail_forward", description: "Forward a message with an optional Markdown or HTML introduction. Includes original attachments by default.",
        parameters: obj({ folder, uid, to: arr(str(), { minItems: 1 }), ...body, include_attachments: opt(bool()) }), replay: "safe",
        execute: (args, api, ctx) => withImap(config, clients, async client => reply(await send(config, clients, client, async legacy => {
          const original = await forwardMessage(client, args);
          return { ...original, ...await render(args, legacy, original) };
        }, await toolAttempt(config, args.to.join(","), api, ctx,
          JSON.stringify(["forward", args.folder ?? "INBOX", args.uid, args.include_attachments ?? true]))))),
      })),
      withStrictToolArguments(defineTool({
        name: "mail_mark", description: "Set or clear seen and/or flagged for the specified UIDs. Other flags are preserved.",
        parameters: obj({ folder, uids: ids, seen: opt(bool()), flagged: opt(bool()) }),
        execute: args => withImap(config, clients, async client => {
          await mark(client, args.folder ?? "INBOX", args.uids, args.seen, args.flagged);
          return reply("Flags updated");
        }),
      }), ({ seen, flagged }) => seen === undefined && flagged === undefined ? 'provide at least one of "seen" or "flagged"' : undefined),
      defineTool({
        name: "mail_move", description: "Move the specified UIDs to an existing destination mailbox. UIDs are local to each folder.",
        parameters: obj({ folder, uids: ids, destination: str({ minLength: 1 }) }),
        execute: args => withImap(config, clients, async client => {
          await move(client, args.folder ?? "INBOX", args.uids, args.destination);
          return reply("Messages moved");
        }),
      }),
    ],
    ownMessages: (since, until) => withImap(config, clients, client => ownSent(client, config.address, since, until)),
    watchSource: mailWatchSource(config, clients),
    async start(host) {
      attachments = host.attachments;
      const stopSent = await startSentReconciliation(config, clients, host);
      try {
        const stopInbox = await watchInbox(config, clients, host, undefined, connection);
        return async () => { await Promise.all([stopSent(), stopInbox()]); };
      } catch (error) { await stopSent(); throw error; }
    },
  };
  plugin.command = createPluginCommand({
    name: "mail", description: "邮件检索、阅读、草稿与发送", capability: plugin.capability, tools: plugin.tools,
    examples: { search: { unseen: true, limit: 10 }, read: { uid: 1 } },
  });
  return plugin;
}

export { mailDescription, mailInstance } from "./settings.ts";
