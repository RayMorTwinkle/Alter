import { definePlugin, textResult as reply, type Context, type Plugin, type Json } from "@alter/plugin-sdk";
import { openMailState, type MailState } from "./state.ts";
import { mailInstance } from "./settings.ts";
import { composeBody, type BodyArgs } from "./compose-body.ts";
import { saveAttachment } from "./attachment.ts";
import { defaultClients, withImap, type MailClients } from "./client.ts";
import { mailConfigFromEnv, validAddress, type MailConfig } from "./config.ts";
import { contacts, folders, mark, move } from "./mailbox.ts";
import { external, ownSent, read } from "./read.ts";
import { search } from "./search.ts";
import { saveDraft, send, startSentReconciliation, toolAttempt } from "./send.ts";
import { forwardMessage, replyMessage, replyRecipients } from "./thread.ts";
import { mailWatchSource, watchInbox } from "./watch.ts";

export { mailConfigFromEnv, type MailConfig } from "./config.ts";
export type { MailClients, MailConnection } from "./client.ts";

type Single = { folder?: string; uid: number };
type Batch = { folder?: string; uids: number[] };
type Compose = BodyArgs & { to: string; subject: string };
function tool<A>(fn: (args: A,ctx: Context) => Promise<Json>) {
  return (args: Record<string,Json>,ctx: Context) => fn(args as A,ctx);
}

export function mailHandlers(config: MailConfig, clients: MailClients, state: MailState): Plugin {
  const watch = mailWatchSource(config,clients);
  return {
    watchSource: {
      authorize: where => watch.authorize(where),
      poll: ({where,since,until}) => watch.poll(where,since,until),
    },
    ownMessages: ({since,until}) => withImap(config, clients, client => ownSent(client, config.address, since, until)),
    async fileDelivery({file,recipient},ctx) {
      const to = recipient ?? config.address;
      if (!validAddress(to)) throw new Error("Expected a valid recipient email address");
      const attempt = await toolAttempt(config,to,state,ctx);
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
    tools: {
      folders: tool<unknown>(() => withImap(config, clients, async client => external(await folders(client), "No folders"))),
      search: tool<Parameters<typeof search>[1]>((args,ctx) => withImap(config, clients, async client => external(await search(client, args)))),
      read: tool<Single>((args,ctx) => withImap(config, clients, async client => external([await read(client, args.uid, args.folder)]))),
      attachment: tool<Single & { index: number }>((args,ctx) => withImap(config, clients, async client => external([await saveAttachment(client,
          config.dataDir, config.address, args.folder ?? "INBOX", args.uid, args.index, ctx.attachments)]))),
      contacts: tool<{query?:string;limit?:number}>((args,ctx) => withImap(config, clients, async client => external(await contacts(client, config.address, args.query, args.limit), "No matching contacts"))),
      draft: tool<Compose>(async (args,ctx) => {
          await saveDraft(config, clients, async () => ({ to: args.to, subject: args.subject, ...await composeBody(args, ctx.attachments) }), state, ctx);
          return reply("Draft saved");
        }),
      send: tool<Compose>((args, ctx) => withImap(config, clients, async client =>
          reply(await send(config, clients, client, async () => ({ to: args.to, subject: args.subject, ...await composeBody(args, ctx.attachments) }),
            await toolAttempt(config, args.to, state, ctx))))),
      reply: tool<Single & BodyArgs & { reply_all?:boolean }>((args, ctx) => withImap(config, clients, async client => reply(await send(config, clients, client,
          async () => ({ ...await replyMessage(client, config.address, args), ...await composeBody(args, ctx.attachments) }),
          await toolAttempt(config, undefined, state, ctx, JSON.stringify(["reply", args.folder ?? "INBOX", args.uid, args.reply_all ?? false])))))),
      forward: tool<Single & BodyArgs & {to:string[];include_attachments?:boolean}>((args, ctx) => withImap(config, clients, async client => reply(await send(config, clients, client, async () => {
          const original = await forwardMessage(client, args);
          return { ...original, ...await composeBody(args, ctx.attachments, original) };
        }, await toolAttempt(config, args.to.join(","), state, ctx,
          JSON.stringify(["forward", args.folder ?? "INBOX", args.uid, args.include_attachments ?? true])))))),
      mark: tool<Batch & {seen?:boolean;flagged?:boolean}>((args,ctx) => withImap(config, clients, async client => {
          await mark(client, args.folder ?? "INBOX", args.uids, args.seen, args.flagged);
          return reply("Flags updated");
        })),
      move: tool<Batch & { destination:string }>((args,ctx) => withImap(config, clients, async client => {
          await move(client, args.folder ?? "INBOX", args.uids, args.destination);
          return reply("Messages moved");
        })),
    },
  };
}

export default definePlugin(() => {
  let instance: ReturnType<typeof mailInstance>;
  let state: MailState | undefined;
  let stopInbox: (() => Promise<void>) | undefined, stopSent: (() => Promise<void>) | undefined;
  // The runner verifies handler names before init, while settings belong to the new instance.
  let handlers: Plugin;
  return {
    async init(ctx) {
      const env = ctx.settings as NodeJS.ProcessEnv;
      const config = mailConfigFromEnv(env);
      if (!config) throw new Error("Missing mail settings");
      instance = mailInstance(env, () => { void ctx.statusChanged().catch(() => {}); });
      state = openMailState(ctx.dataDir);
      handlers = mailHandlers(config,defaultClients,state);
      // Neither server availability nor a backlog of Sent checks gates initialization.
      stopSent = startSentReconciliation(config,defaultClients,state).stop;
      stopInbox = watchInbox(config, defaultClients, ctx, undefined, instance.connection, state).stop;
    },
    check: (_,probe) => instance.status(probe),
    describe: (args,ctx) => handlers.describe!(args,ctx),
    watchSource: {
      authorize: (where,ctx) => handlers.watchSource!.authorize(where,ctx),
      poll: (args,ctx) => handlers.watchSource!.poll(args,ctx),
    },
    ownMessages: (args,ctx) => handlers.ownMessages!(args,ctx),
    fileDelivery: (args,ctx) => handlers.fileDelivery!(args,ctx),
    tools: Object.fromEntries(["folders","search","read","attachment","contacts","draft","send","reply","forward","mark","move"]
      .map(name => [name, (args: Record<string,Json>,ctx: Context) => handlers.tools![name]!(args,ctx)])),
    async close() {
      try { await Promise.all([stopInbox?.(),stopSent?.()]); }
      finally { state?.close(); }
    },
  };
});
