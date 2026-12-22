import { createHash } from "node:crypto";
import { Notifications, notificationContext, updateNotification, type Notification } from "./notifications.ts";
import { PublicOrigin, alterOriginFromRedirect } from "./public-origin.ts";
import { answerUserPermission } from "./broker.ts";
import { context, conversationDoc } from "./runtime.ts";
import { observeSurface, type AlterApp } from "./observe.ts";
import { submitMessage } from "./timeline.ts";
import { isApprovalDecision, type ApprovalDecision, type Attachment } from "@alter/plugin-sdk";
type Invoke = {kind:"channel";name:"notifications"|"approvals";args:unknown};
function check(value:unknown,message:string):asserts value { if (!value) throw Error(message); }
const record = (v:unknown):v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// Written in the permission transaction, including when the RPC reply never reaches the channel.
const Answers = conversationDoc<{ rows: { channel: string; requestId: string; decision: ApprovalDecision }[] }>(
  "channel-answers", () => ({ rows: [] }));

export async function openChannel(app: AlterApp, id: string, label: string, run: (call: Invoke) => Promise<unknown>) {
  let closed = false;
  const unregister = app.registerUserChannel({ id, label });
  const dirty = new Set<"notifications"|"approvals">();
  let timer: NodeJS.Timeout | undefined;
  let sending = false, ready = false;
  async function notice(item: Notification) {
    const details = await notificationContext(app.main,item);
    const task = details?.taskId ?? item.taskId;
    const origin = task && alterOriginFromRedirect((await app.harness.snapshot(PublicOrigin,app.main.id,context))?.origin);
    const url = origin && new URL("/app",origin);
    if (url && task) url.searchParams.set("task",task);
    const { id,title,body,kind,taskId,heartbeatId,heartbeatAt,askFeedback,feedback } = item;
    return { id,title,body,kind,taskId,heartbeatId,heartbeatAt,askFeedback,feedback,details,url:url ? url.href : undefined };
  }
  const observation = await observeSurface(app,event => {
    if (event.event === "notifications") dirty.add("notifications");
    if (event.event === "pending") dirty.add("approvals");
    schedule();
  }).catch(error => { unregister(); throw error; });
  function schedule(delay = 0) {
    if (ready && !closed && !sending && !timer && dirty.size) timer = setTimeout(pump,delay).unref();
  }
  async function pump() {
    timer = undefined;
    sending = true;
    let failed = false;
    for (const name of [...dirty]) {
      dirty.delete(name);
      try {
        const state = observation.snapshot();
        const args = name === "notifications" ? await Promise.all(state.notifications.filter(n =>
          (!n.channel || n.channel === id) && n.kind !== "event" && n.level === "now" && n.status === "unread" &&
          n.pushedAt === undefined && n.delivery?.channel !== id).map(notice)) :
          { pending: state.pending, answered: Object.fromEntries((await app.harness.snapshot(Answers,app.main.id,context))?.rows
            .filter(row => row.channel === id).map(row => [row.requestId,row.decision]) ?? []) };
        if (!closed) await run({kind:"channel",name,args:JSON.parse(JSON.stringify(args))});
      } catch {
        if (!closed) console.warn("Channel snapshot failed, retrying",id,name);
        dirty.add(name);
        failed = true;
      }
    }
    sending = false;
    schedule(failed ? 5000 : 0);
  }
  function refresh() { dirty.add("notifications"); dirty.add("approvals"); schedule(); }
  async function request(method: string, p: unknown) {
    check(!closed && record(p),"Inactive channel");
    if (method === "channel.answer") {
      const {requestId,decision} = p;
      check(typeof requestId === "string" && isApprovalDecision(decision),"Invalid decision");
      const result = await answerUserPermission(app.main,{requestId,decision},async tx => {
        const doc = await tx.doc(Answers,app.main.id);
        doc.rows = [...doc.rows.slice(-999),{channel:id,requestId,decision}];
      });
      return !result.isError && result.output[0]?.text === "delivered";
    }
    check(typeof p.id === "string" && p.id.length > 0 && p.id.length <= 512,"Invalid channel id");
    const at = typeof p.at === "number" && Number.isSafeInteger(p.at) ? p.at : app.now();
    if (method === "channel.submit") {
      check(typeof p.text === "string" && (p.text || Array.isArray(p.attachments) && p.attachments.length),"Invalid message");
      const files: Attachment[] = [];
      if (p.attachments !== undefined) {
        check(Array.isArray(p.attachments) && p.attachments.length <= 32,"Invalid attachments");
        for (const f of p.attachments) {
          check(record(f) && typeof f.path === "string" && f.source === id,"Invalid receipt");
          const file = await app.attachments.read(f.path);
          check(f.name === file.name && f.size === file.content.length && f.sha256 === createHash("sha256").update(file.content).digest("hex") &&
            typeof f.type === "string","Invalid receipt");
          files.push({path:f.path,name:file.name,type:f.type,source:id,size:f.size,sha256:f.sha256});
        }
      }
      check(!closed,"Inactive channel");
      const reply = record(p.reply) ? p.reply : {};
      const task = typeof reply.taskId === "string" && reply.taskId !== "main" ? reply.taskId : undefined;
      const key = id + "-" + p.id;
      if (!task && await app.main.commit(tx => tx.submissionByRequest(app.main.id,key),context)) return {};
      if (!task) await app.watches.message({source:id,kind:"message",ref:p.id,at,untrusted:true,
        text:p.text,summary:p.text.slice(0,512),chatId:typeof p.chatId === "string" ? p.chatId : undefined,
        contact:typeof p.contact === "string" ? p.contact : undefined});
      if (typeof reply.notificationId === "string") await updateNotification(app.main,reply.notificationId,
        {reply:{heartbeatId:typeof reply.heartbeatId === "string" ? reply.heartbeatId : undefined}},at);
      const attachments = files.length ? files : undefined;
      if (task) {
        const result = await app.replyToTask(task,p.text,key,attachments);
        if ("error" in result) return {error:result.error};
      } else await submitMessage(app.main,p.text,id,key,undefined,attachments);
      return {};
    }
    const item = (await app.harness.snapshot(Notifications,app.main.id,context))?.entries.find(n => n.id === p.id);
    if (!item || item.channel && item.channel !== id) return null;
    if (method === "channel.delivery") {
      check(p.status === "delivered" || p.status === "unconfirmed","Invalid delivery status");
      await updateNotification(app.main,p.id,p.status === "delivered" ? {pushedAt:at} : {delivery:{channel:id,status:"unconfirmed"}});
      return;
    }
    check(method === "channel.feedback" && (p.feedback === "useful" || p.feedback === "useless"),"Invalid feedback");
    return await updateNotification(app.main,p.id,{feedback:p.feedback}) ? notice({...item,feedback:p.feedback}) : null;
  }
  return {request, start() { ready = true; refresh(); }, refresh, close() { closed = true; clearTimeout(timer); observation.detach(); unregister(); }};
}
