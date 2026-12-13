import { AddressBook, ArrowLeft, ChatText, Microphone, MicrophoneSlash, NotePencil, Phone, PhoneIncoming, PhoneOutgoing, PhoneX } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { readCache, writeCache } from "../cache.ts";
import { dismissCall, joinCall, leaveCall, setMuted, useCall, type CallState } from "../call-audio.ts";
import { clock } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { Node, PhoneCall, PhoneCategory, PhoneContact, PhoneSms } from "../types.ts";
import { Sheet } from "./Sheets.tsx";
import { Empty, ItemIcon, Section, Tabs } from "./Ui.tsx";

type View = "sms" | "calls" | "contacts";
type Filter = PhoneCategory | "all";
type Page<T> = { items: T[]; next?: string; error?: string; loading: boolean; more?: boolean };
// A service brand texts from several gateway numbers; its thread gathers them by the 【Sender】 tag instead.
type Thread = { number: string; title?: string; brand?: string };

function duration(sec: number) {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  return m < 60 ? `${m}:${String(sec % 60).padStart(2, "0")}` : `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
}

// Service SMS lead with 【Sender】; that names a thread better than a 20-digit gateway number.
function brand(body: string) { return /^\s*【([^】]{1,16})】/.exec(body)?.[1]; }
function stripBrand(body: string) { return body.replace(/^\s*【[^】]{1,16}】/, ""); }

// One list read live from the phone. The first page paints from the last answer while the phone (often on a slow link) is asked again.
function usePhoneList<T>(node: Node, key: string, fetch: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string }>, cache = true) {
  const [page, setPage] = useState<Page<T>>({ items: [], loading: true });
  const seq = useRef(0);
  async function load(more?: string) {
    const run = ++seq.current;
    const cacheKey = cache && !more ? `phone:${node.id}:${key}` : undefined;
    const cached = cacheKey ? readCache<Page<T>>(cacheKey) : undefined;
    setPage(p => more ? { ...p, loading: true, more: true, error: undefined } : { items: [], ...cached, loading: true, error: undefined });
    try {
      const result = await fetch(more);
      if (run !== seq.current) return;
      setPage(p => ({ items: more ? [...p.items, ...result.items] : result.items, next: result.nextCursor, loading: false }));
      if (cacheKey) writeCache(cacheKey, { items: result.items, next: result.nextCursor, loading: false });
    } catch (err) {
      if (run !== seq.current) return;
      setPage(p => ({ ...(more || p.items.length ? p : { items: [] }), loading: false, error: (err as Error).message }));
    }
  }
  useEffect(() => { if (node.online) void load(); }, [node.id, node.online, key]);
  return { page, load };
}

function ListState<T>({ page, empty, onRetry, children }: { page: Page<T>; empty: string; onRetry: () => void; children: React.ReactNode }) {
  const t = useT().nodePhone;
  if (page.error && !page.items.length) return <Empty title={t.failed} hint={page.error} action={<button className="btn" onClick={onRetry}>{t.retry}</button>} />;
  if (!page.items.length) return page.loading ? <p className="group-hint">{t.loading}</p> : <Empty title={empty} />;
  return <>{children}</>;
}

function MoreButton<T>({ page, onMore }: { page: Page<T>; onMore: (cursor: string) => void }) {
  const t = useT().nodePhone;
  if (!page.items.length || !page.next) return null;
  return <button className="btn phone-more" disabled={page.loading} onClick={() => onMore(page.next!)}>{page.loading && page.more ? t.loading : t.more}</button>;
}

// Call back / text buttons at the end of a call or contact row.
function RowActions({ number, onDial, onText }: { number: string; onDial: (n: string) => void; onText: (n: string) => void }) {
  const t = useT().nodePhone;
  return (
    <span className="list-trail phone-actions">
      <button className="icon-btn ghost" onClick={() => onDial(number)} title={t.dial} aria-label={t.dial}><Phone /></button>
      <button className="icon-btn ghost" onClick={() => onText(number)} title={t.text} aria-label={t.text}><ChatText /></button>
    </span>
  );
}

// SMS grouped into one row per sender, newest first, like the phone's own messages app.
function SmsThreads({ node, query, onOpen }: { node: Node; query: string; onOpen: (thread: Thread) => void }) {
  const t = useT().nodePhone;
  const [filter, setFilter] = useState<Filter>("other");
  const { page, load } = usePhoneList<PhoneSms>(node, `sms:${filter}:${query}`, cursor =>
    api.phoneSms(node.id, { limit: 60, ...(query && { query }), ...(cursor && { cursor }), ...(filter !== "all" && { category: filter }) }), !query);
  const threads = new Map<string, PhoneSms[]>();
  for (const sms of page.items) { const key = brand(sms.body) ?? sms.number; threads.set(key, [...(threads.get(key) ?? []), sms]); }
  return <>
    <div className="chip-row phone-cats" role="radiogroup" aria-label={t.filter}>
      {(["other", "verification", "marketing", "all"] as const).map(id => (
        <button key={id} role="radio" aria-checked={filter === id} className={`chip-btn${filter === id ? " active" : ""}`} onClick={() => setFilter(id)}>
          {id === "all" ? t.all : t.categories[id]}
        </button>
      ))}
    </div>
    <ListState page={page} empty={t.noSms} onRetry={() => void load()}>
      <ul className="list">
        {[...threads.entries()].map(([key, items]) => {
          const last = items[0]!;
          const name = brand(last.body);
          const unread = items.some(s => s.direction === "incoming" && !s.read);
          return (
            <li key={key} className={`list-row phone-row${last.category === "marketing" ? " quiet" : ""}`}>
              <ItemIcon icon={ChatText} state={unread ? "on" : "off"} />
              <button className="list-main" onClick={() => onOpen({ number: last.number, title: name, brand: name })}>
                <span className="list-title"><b>{name ?? last.number}</b>{items.length > 1 && <small>{items.length}</small>}</span>
                <span className="phone-body">{last.direction === "outgoing" ? `${t.me}：` : ""}{name ? stripBrand(last.body) : last.body}</span>
              </button>
              <span className="list-trail phone-stack">
                <small className="phone-time">{clock(last.at)}</small>
                {last.category === "verification" && last.code && <span className="tag">{last.code}</span>}
              </span>
            </li>
          );
        })}
      </ul>
    </ListState>
    <MoreButton page={page} onMore={cursor => void load(cursor)} />
  </>;
}

// One conversation: bubbles oldest to newest, a reply box at the bottom.
function SmsThread({ node, thread, onBack, onDial }: { node: Node; thread: Thread; onBack: () => void; onDial: (n: string) => void }) {
  const t = useT().nodePhone;
  const [number, setNumber] = useState(thread.number);
  const fresh = !thread.number;
  const { page, load } = usePhoneList<PhoneSms>(node, `thread:${thread.brand ?? thread.number}`, cursor =>
    !thread.number ? Promise.resolve({ items: [] })
      : api.phoneSms(node.id, { ...(thread.brand ? { query: `【${thread.brand}】` } : { number: thread.number }), limit: 50, ...(cursor && { cursor }) }));
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error?: boolean }>();
  const valid = /^\+?[0-9][0-9 ()-]{1,30}$/.test(number.trim());
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [page.items.length]);
  async function send() {
    setBusy(true); setNote(undefined);
    try {
      const receipt = await api.phoneSendSms(node.id, { number: number.trim(), body });
      setNote({ text: receipt.message }); setBody("");
      if (!fresh) void load();
    } catch (err) { setNote({ text: (err as Error).message, error: true }); }
    setBusy(false);
  }
  return (
    <div className="phone-thread">
      <div className="phone-thread-head">
        <button className="icon-btn ghost" onClick={onBack} aria-label={t.back}><ArrowLeft /></button>
        {fresh
          ? <input className="input" inputMode="tel" autoFocus value={number} onChange={e => setNumber(e.target.value)} placeholder={t.number} aria-label={t.number} />
          : <span className="phone-thread-title"><b>{thread.title ?? thread.number}</b>{thread.title && !thread.brand && <small>{thread.number}</small>}</span>}
        {!fresh && <button className="icon-btn ghost" onClick={() => onDial(thread.number)} title={t.dial} aria-label={t.dial}><Phone /></button>}
      </div>
      {!fresh && (
        <div className="phone-bubbles">
          {page.next && <button className="btn phone-more" disabled={page.loading} onClick={() => void load(page.next)}>{t.older}</button>}
          <ListState page={page} empty={t.noSms} onRetry={() => void load()}>
            {[...page.items].reverse().map(sms => (
              <div key={sms.id} className={`phone-bubble ${sms.direction === "outgoing" ? "out" : "in"}`}>
                <p>{thread.brand ? stripBrand(sms.body) : sms.body}</p>
                <small>{clock(sms.at)}{sms.code && ` · ${t.categories.verification} ${sms.code}`}</small>
              </div>
            ))}
          </ListState>
          <div ref={end} />
        </div>
      )}
      <div className="phone-reply">
        <textarea className="input" rows={2} value={body} onChange={e => setBody(e.target.value)} placeholder={t.message} aria-label={t.message} maxLength={4000}
          onKeyDown={e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && valid && body.trim() && !busy) void send(); }} />
        <button className="btn primary" disabled={!valid || !body.trim() || busy} onClick={() => void send()}>{busy ? t.working : t.send}</button>
      </div>
      {note && <p className={`phone-note${note.error ? " error" : ""}`} role="status">{note.text}</p>}
      <p className="group-hint">{t.smsHint}</p>
    </div>
  );
}

function CallList({ node, query, onDial, onText }: { node: Node; query: string; onDial: (n: string) => void; onText: (n: string) => void }) {
  const t = useT().nodePhone;
  const { page, load } = usePhoneList<PhoneCall>(node, `calls:${query}`, cursor =>
    api.phoneCalls(node.id, { limit: 50, ...(query && { query }), ...(cursor && { cursor }) }), !query);
  return <>
    <ListState page={page} empty={t.noCalls} onRetry={() => void load()}>
      <ul className="list">
        {page.items.map(call => {
          const missed = call.category === "missed" || call.category === "rejected" || call.category === "blocked";
          const icon = call.category === "outgoing" ? PhoneOutgoing : missed ? PhoneX : call.category === "incoming" ? PhoneIncoming : Phone;
          return (
            <li key={call.id} className="list-row phone-row">
              <ItemIcon icon={icon} state={call.category === "missed" ? "alert" : "off"} />
              <span className="list-main">
                <span className={`list-title${call.category === "missed" ? " phone-missed" : ""}`}><b>{call.name || call.number}</b>{call.name && <small>{call.number}</small>}</span>
                <span className="list-meta">{[t.calls[call.category], call.duration > 0 && duration(call.duration), clock(call.at)].filter(Boolean).join(" · ")}</span>
              </span>
              <RowActions number={call.number} onDial={onDial} onText={onText} />
            </li>
          );
        })}
      </ul>
    </ListState>
    <MoreButton page={page} onMore={cursor => void load(cursor)} />
  </>;
}

function ContactList({ node, query, onDial, onText }: { node: Node; query: string; onDial: (n: string) => void; onText: (n: string) => void }) {
  const t = useT().nodePhone;
  const { page, load } = usePhoneList<PhoneContact>(node, `contacts:${query}`, cursor =>
    api.phoneContacts(node.id, { limit: 100, ...(query && { query }), ...(cursor && { cursor }) }), !query);
  return <>
    <ListState page={page} empty={t.noContacts} onRetry={() => void load()}>
      <ul className="list">
        {page.items.map(contact => (
          <li key={contact.id} className="list-row phone-row">
            <ItemIcon icon={AddressBook} state="off" />
            <span className="list-main">
              <span className="list-title"><b>{contact.name || contact.number}</b></span>
              {contact.name && <span className="list-meta">{contact.number}</span>}
            </span>
            <RowActions number={contact.number} onDial={onDial} onText={onText} />
          </li>
        ))}
      </ul>
    </ListState>
    <MoreButton page={page} onMore={cursor => void load(cursor)} />
  </>;
}

// The phone in one panel: messages, calls and contacts, with dialing and texting from the phone itself.
// A click here is the user's own confirmation, so no model approval follows.
function PhoneCenter({ node }: { node: Node }) {
  const t = useT().nodePhone;
  const [view, setView] = useState<View>("sms");
  const [thread, setThread] = useState<Thread | null>(null);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [note, setNote] = useState<{ text: string; error?: boolean; dialed?: boolean }>();
  useEffect(() => { const id = setTimeout(() => setSearch(query.trim()), 300); return () => clearTimeout(id); }, [query]);

  async function dial(number: string) {
    if (!confirm(t.confirmDial(number))) return;
    setNote({ text: t.working });
    try { setNote({ text: (await api.phoneDial(node.id, { number })).message, dialed: true }); }
    catch (err) { setNote({ text: (err as Error).message, error: true }); }
  }
  async function hangup() {
    try { setNote({ text: (await api.phoneHangup(node.id)).message }); }
    catch (err) { setNote({ text: (err as Error).message, error: true }); }
  }
  const text = (number: string) => setThread({ number });

  if (!node.online) return <Empty title={t.offline} />;
  if (thread) return <SmsThread node={node} thread={thread} onBack={() => setThread(null)} onDial={n => void dial(n)} />;
  return (
    <div className="phone-center">
      <div className="phone-bar">
        <Tabs label={t.title} value={view} onChange={v => { setView(v); setQuery(""); setSearch(""); }}
          items={[{ id: "sms", label: t.sms }, { id: "calls", label: t.callLog }, { id: "contacts", label: t.contacts }]} />
        <span className="phone-bar-actions">
          <button className="btn" onClick={() => setThread({ number: "" })}><NotePencil /> {t.compose}</button>
          <DialButton onDial={n => void dial(n)} />
        </span>
      </div>
      <input type="search" className="phone-search" value={query} onChange={e => setQuery(e.target.value)}
        placeholder={view === "contacts" ? t.searchContacts : t.search} aria-label={t.search} />
      {note && (
        <p className={`phone-note${note.error ? " error" : ""}`} role="status">
          {note.text} {note.dialed && <button className="link" onClick={() => void hangup()}>{t.hangup}</button>}
        </p>
      )}
      {view === "sms" ? <SmsThreads node={node} query={search} onOpen={setThread} />
        : view === "calls" ? <CallList node={node} query={search} onDial={n => void dial(n)} onText={text} />
        : <ContactList node={node} query={search} onDial={n => void dial(n)} onText={text} />}
    </div>
  );
}

// A number pad would be overkill on a computer: a small field that opens from the button.
function DialButton({ onDial }: { onDial: (number: string) => void }) {
  const t = useT().nodePhone;
  const [open, setOpen] = useState(false);
  const [number, setNumber] = useState("");
  const valid = /^\+?[0-9][0-9 ()-]{1,30}$/.test(number.trim());
  if (!open) return <button className="btn" onClick={() => setOpen(true)}><Phone /> {t.dialPad}</button>;
  return (
    <form className="phone-dial" onSubmit={e => { e.preventDefault(); if (valid) { onDial(number.trim()); setOpen(false); setNumber(""); } }}>
      <input className="input" inputMode="tel" autoFocus value={number} onChange={e => setNumber(e.target.value)} placeholder={t.number} aria-label={t.number}
        onKeyDown={e => { if (e.key === "Escape") setOpen(false); }} />
      <button className="btn primary" disabled={!valid}>{t.dial}</button>
    </form>
  );
}

// On the node page the phone is one row; the full view opens as a panel.
export function NodePhone({ node }: { node: Node }) {
  const t = useT().nodePhone;
  const [open, setOpen] = useState(false);
  return (
    <Section title={t.title}>
      <ul className="list">
        <li className="list-row">
          <ItemIcon icon={Phone} state={node.online ? "on" : "off"} />
          <span className="list-main">
            <span className="list-title"><b>{t.entry}</b></span>
            <span className="list-meta">{node.online ? t.entryHint : t.offline}</span>
          </span>
          <span className="list-trail"><button className="btn" disabled={!node.online} onClick={() => setOpen(true)}>{t.open}</button></span>
        </li>
      </ul>
      {open && <Sheet title={`${node.name} · ${t.title}`} onClose={() => setOpen(false)} wide><PhoneCenter node={node} /></Sheet>}
    </Section>
  );
}

type ActionableNoticeInput = {
  id: string; title: string; body?: string; source: string;
  ongoing?: boolean; dismissed?: boolean; expiresAt?: number;
  nodeId?: string; actions?: import("../types.ts").NativeNotificationAction[];
};

type ActiveNotice = {
  id: string; title: string; body?: string; nodeId?: string;
  isPhoneCall: boolean; muted: boolean;
  actions?: import("../types.ts").NativeNotificationAction[];
};

// An ongoing interactive notice: either a phone call or any plugin notice declaring action buttons.
export function activeNotice(notices: ActionableNoticeInput[], id?: string): ActiveNotice | undefined {
  const now = Date.now();
  const notice = notices.find(n => n.ongoing && !n.dismissed && (n.expiresAt ?? Infinity) > now &&
    (n.source.startsWith("node-phone-") || (n.actions && n.actions.length > 0)) && (!id || n.id === id));
  if (!notice) return;
  const isPhoneCall = notice.source.startsWith("node-phone-");
  const nodeId = notice.nodeId ?? (isPhoneCall ? notice.source.slice("node-phone-".length) : undefined);
  const muted = isPhoneCall && /已静音|已靜音/.test(notice.title);
  const title = isPhoneCall
    ? notice.title.replace(/^(来电|來電)[:：]\s*/, "").replace(/\s*[·（(]?\s*(已静音|已靜音)\s*[)）]?/, "")
    : notice.title;
  return { id: notice.id, title, body: notice.body, nodeId, isPhoneCall, muted, actions: notice.actions };
}

// The phone's ring notice, reduced to what the call card needs. Removed once ADR-0046 `stream` lets the notice
// itself declare "join the call here" as a generic action.
export function ringingCall(notices: ActionableNoticeInput[], id?: string) {
  const active = activeNotice(notices, id);
  if (!active || !active.isPhoneCall || !active.nodeId) return;
  return { id: active.id, title: active.title, nodeId: active.nodeId, muted: active.muted };
}
type Ring = NonNullable<ReturnType<typeof ringingCall>>;

function useClock(on: boolean) {
  const [, tick] = useState(0);
  useEffect(() => { if (!on) return; const id = setInterval(() => tick(n => n + 1), 1000); return () => clearInterval(id); }, [on]);
}

// Buttons a plugin declared on its live notice; each one runs that plugin's tool through the generic node plugin RPC.
function DeclaredActions({ notice, onDone }: { notice: ActiveNotice; onDone?: () => void }) {
  const t = useT().nodePhone;
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  async function run(action: NonNullable<ActiveNotice["actions"]>[number]) {
    setBusy(action.id); setError("");
    try {
      await api.invokeNodePluginTool(action.invoke.nodeId, action.invoke.pluginId, action.invoke.tool, action.invoke.args ?? {});
      if (!action.keepOpen) onDone?.();
    } catch (err) { setError((err as Error).message); }
    setBusy("");
  }
  return <>
    <div className="call-actions">
      {(notice.actions ?? []).map(action => (
        <button key={action.id} disabled={!!busy || action.disabled} onClick={() => void run(action)}
          className={action.style === "primary" ? "btn call-answer" : action.style === "danger" ? "btn call-hangup" : "btn"}>
          {busy === action.id ? t.working : action.label}
        </button>
      ))}
    </div>
    {error && <span className="call-hint"><span className="phone-note error" role="alert">{error}</span></span>}
  </>;
}

// Ringing: answer here (audio relayed to this device), hang up, silence; answering on the phone's speaker stays as a fallback.
function RingActions({ ring }: { ring: Ring }) {
  const t = useT().nodePhone;
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  async function run(kind: "speaker" | "hangup" | "silence") {
    setBusy(kind); setError("");
    try { await (kind === "speaker" ? api.phoneAnswer(ring.nodeId) : kind === "hangup" ? api.phoneHangup(ring.nodeId) : api.phoneSilence(ring.nodeId)); }
    catch (err) { setError((err as Error).message); }
    setBusy("");
  }
  return <>
    <div className="call-actions">
      <button className="btn call-answer" disabled={!!busy} onClick={() => joinCall(ring.nodeId, ring.title)}><Phone weight="fill" /> {t.answer}</button>
      <button className="btn call-hangup" disabled={!!busy} onClick={() => void run("hangup")}><PhoneX weight="fill" /> {busy === "hangup" ? t.working : t.hangup}</button>
      <button className="btn" disabled={!!busy || ring.muted} onClick={() => void run("silence")}>{ring.muted ? t.muted : t.silence}</button>
    </div>
    <span className="call-hint">
      {error ? <span className="phone-note error" role="alert">{error}</span> : t.answerHint}
      {" "}<button className="link" disabled={!!busy} onClick={() => void run("speaker")}>{busy === "speaker" ? t.working : t.onPhone}</button>
    </span>
  </>;
}

// In a call on this device: who, how long, mute the mic, hang up.
function InCall({ call }: { call: CallState }) {
  const t = useT().nodePhone;
  useClock(call.phase === "live");
  const [error, setError] = useState("");
  const secs = call.startedAt ? Math.floor((Date.now() - call.startedAt) / 1000) : 0;
  const status = call.phase === "connecting" ? t.connecting : call.phase === "ended"
    ? (call.error === "busy" ? t.busy : call.error === "unreachable" ? t.callFailed : call.error ? `${t.callFailed}：${call.error}` : t.ended)
    : call.weak ? t.weak : duration(secs);
  async function hangup() {
    setError("");
    try { await api.phoneHangup(call.nodeId); } catch (err) { setError((err as Error).message); }
    leaveCall();
  }
  return <>
    <div className="call-actions">
      {call.phase === "ended" ? <button className="btn" onClick={dismissCall}>{t.dismiss}</button> : <>
        <button className={`btn${call.muted ? " active" : ""}`} disabled={call.phase !== "live"} onClick={() => setMuted(!call.muted)}>
          {call.muted ? <MicrophoneSlash weight="fill" /> : <Microphone />} {call.muted ? t.unmute : t.mute}
        </button>
        <button className="btn call-hangup" onClick={() => void hangup()}><PhoneX weight="fill" /> {t.hangup}</button>
        <button className="btn" onClick={leaveCall} title={t.toPhoneHint}>{t.toPhone}</button>
      </>}
    </div>
    <span className="call-hint">{error ? <span className="phone-note error" role="alert">{error}</span> : <span className={call.phase === "ended" || call.weak ? "call-warn" : ""}>{status}</span>}</span>
  </>;
}

// The live-notice card shared by the in-app banner and the desktop popup: a call in progress here,
// a ringing phone, or any other plugin's live notice with its declared actions.
function NoticeCard({ notice, call, nodes, onClose, onDone }: {
  notice?: ActiveNotice; call: CallState | null; nodes: Node[]; onClose?: () => void; onDone?: () => void;
}) {
  const t = useT().nodePhone;
  const ring = call ? undefined : notice?.isPhoneCall && notice.nodeId ? { id: notice.id, title: notice.title, nodeId: notice.nodeId, muted: notice.muted } : undefined;
  const nodeId = call?.nodeId ?? notice?.nodeId;
  const device = nodeId ? nodes.find(n => n.id === nodeId)?.name : undefined;
  const label = call ? (call.phase === "ended" ? t.ended : t.inCall) : ring ? t.incoming : notice?.body ?? "";
  return <>
    <div className="call-popup-head">
      <span className={`call-pulse${call ? " live" : ""}`}>{call ? <Phone weight="fill" /> : <PhoneIncoming weight="fill" />}</span>
      <span className="call-who">
        {(label || device) && <small>{[label, device].filter(Boolean).join(" · ")}</small>}
        <b>{call?.title ?? notice!.title}</b>
      </span>
      {onClose && <button className="icon-btn ghost" onClick={onClose} aria-label={t.dismiss}>×</button>}
    </div>
    {call ? <InCall call={call} /> : ring ? <RingActions ring={ring} /> : <DeclaredActions notice={notice!} onDone={onDone} />}
  </>;
}

export function NoticeBanner({ notices, nodes }: { notices: ActionableNoticeInput[]; nodes: Node[] }) {
  const call = useCall();
  const notice = activeNotice(notices);
  if (!call && !notice) return null;
  return <div className="call-banner" role="alertdialog" aria-label={call?.title ?? notice!.title}><NoticeCard notice={notice} call={call} nodes={nodes} /></div>;
}

type PopupBridge = { callPopup?: { close(): void; focusMain(): void; hold?(active: boolean): void } };
const popupBridge = () => (globalThis as { alterDesktop?: PopupBridge }).alterDesktop?.callPopup;

// The desktop's always-on-top window: the same card, alone. The window is loaded ahead of time and hidden,
// so a live notice shows at once; without an id it follows whichever notice is active, and hides itself when that ends.
// While a call runs here it asks the window to stay, since the ring notice is withdrawn once answered.
export function NoticePopup({ id, notices, nodes }: { id?: string; notices: ActionableNoticeInput[]; nodes: Node[] }) {
  const t = useT().nodePhone;
  const call = useCall();
  const notice = activeNotice(notices, id || undefined);
  const shown = useRef<string | undefined>(undefined);
  const active = !!call && call.phase !== "ended";
  useEffect(() => { popupBridge()?.hold?.(active); }, [active]);
  useEffect(() => {
    if (notice || call) shown.current = notice?.id ?? "call";
    else if (shown.current) { shown.current = undefined; popupBridge()?.close(); }
  }, [notice?.id, !!call]);
  if (!notice && !call) return <div className="call-popup"><p className="group-hint">{t.ended}</p></div>;
  const close = () => { if (call?.phase === "ended") dismissCall(); popupBridge()?.close(); };
  return <div className="call-popup" role="alertdialog" aria-label={call?.title ?? notice!.title}>
    <NoticeCard notice={notice} call={call} nodes={nodes} onClose={active ? undefined : close} onDone={() => popupBridge()?.close()} />
  </div>;
}
