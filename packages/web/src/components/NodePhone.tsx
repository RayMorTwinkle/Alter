import { AddressBook, ChatText, Phone, PhoneIncoming, PhoneOutgoing, PhoneX } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { clock } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { Node, PhoneCall, PhoneCategory, PhoneContact, PhoneSms } from "../types.ts";
import { Empty, ItemIcon, Section, Tabs } from "./Ui.tsx";

type View = "sms" | "calls" | "contacts";
type Filter = PhoneCategory | "all";
type Row = PhoneSms | PhoneCall | PhoneContact;
type Page = { items: Row[]; next?: string; error?: string; loading: boolean };

const blank: Page = { items: [], loading: true };

function duration(sec: number) {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  return m < 60 ? `${m}:${String(sec % 60).padStart(2, "0")}` : `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
}

// Service SMS lead with 【Sender】; that names the row better than a 20-digit gateway number.
function smsSender(sms: PhoneSms) {
  const brand = /^\s*【([^】]{1,16})】/.exec(sms.body)?.[1];
  return brand ? { title: brand, sub: sms.number, body: sms.body.replace(/^\s*【[^】]{1,16}】/, "") } : { title: sms.number, body: sms.body };
}

function SmsRow({ sms, onPick }: { sms: PhoneSms; onPick: (number: string) => void }) {
  const t = useT().nodePhone;
  const { title, sub, body } = smsSender(sms);
  return (
    <li className={`list-row phone-row${sms.category === "marketing" ? " quiet" : ""}`}>
      <ItemIcon icon={ChatText} state={sms.direction === "outgoing" || sms.read ? "off" : "on"} />
      <button className="list-main phone-pick" onClick={() => onPick(sms.number)} title={t.pick}>
        <span className="list-title"><b>{title}</b>{sms.direction === "outgoing" ? <small>{t.sent}</small> : sub && <small>{sub}</small>}</span>
        <span className="phone-body">{body}</span>
      </button>
      <span className="list-trail">
        {sms.category === "verification" && <span className="tag">{sms.code ?? t.categories.verification}</span>}
        {sms.category === "marketing" && <span className="tag muted">{t.categories.marketing}</span>}
        <small className="phone-time">{clock(sms.at)}</small>
      </span>
    </li>
  );
}

function CallRow({ call, onPick }: { call: PhoneCall; onPick: (number: string) => void }) {
  const t = useT().nodePhone;
  const missed = call.category === "missed" || call.category === "rejected" || call.category === "blocked";
  const icon = call.category === "outgoing" ? PhoneOutgoing : missed ? PhoneX : call.category === "incoming" ? PhoneIncoming : Phone;
  return (
    <li className="list-row phone-row">
      <ItemIcon icon={icon} state={call.category === "missed" ? "alert" : "off"} />
      <button className="list-main phone-pick" onClick={() => onPick(call.number)} title={t.pick}>
        <span className="list-title"><b>{call.name || call.number}</b>{call.name && <small>{call.number}</small>}</span>
        <span className="list-meta">{[t.calls[call.category], call.duration > 0 && duration(call.duration)].filter(Boolean).join(" · ")}</span>
      </button>
      <span className="list-trail"><small className="phone-time">{clock(call.at)}</small></span>
    </li>
  );
}

function ContactRow({ contact, onPick }: { contact: PhoneContact; onPick: (number: string) => void }) {
  const t = useT().nodePhone;
  return (
    <li className="list-row phone-row">
      <ItemIcon icon={AddressBook} state="off" />
      <button className="list-main phone-pick" onClick={() => onPick(contact.number)} title={t.pick}>
        <span className="list-title"><b>{contact.name || contact.number}</b></span>
        {contact.name && <span className="list-meta">{contact.number}</span>}
      </button>
    </li>
  );
}

// Dial or text from the phone itself. A click here is the user's own confirmation, so no model approval follows.
function Composer({ node, number, setNumber, onSent }: { node: Node; number: string; setNumber: (v: string) => void; onSent: () => void }) {
  const t = useT().nodePhone;
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState<"" | "sms" | "call" | "hangup">("");
  const [note, setNote] = useState<{ text: string; error?: boolean }>();
  const valid = /^\+?[0-9][0-9 ()-]{1,30}$/.test(number.trim());
  async function run(kind: "sms" | "call" | "hangup") {
    if (kind === "sms" && !confirm(t.confirmSms(number.trim()))) return;
    setBusy(kind); setNote(undefined);
    try {
      const receipt = kind === "sms" ? await api.phoneSendSms(node.id, { number: number.trim(), body })
        : kind === "call" ? await api.phoneDial(node.id, { number: number.trim() }) : await api.phoneHangup(node.id);
      setNote({ text: receipt.message });
      if (kind === "sms") { setBody(""); onSent(); }
    } catch (err) { setNote({ text: (err as Error).message, error: true }); }
    setBusy("");
  }
  return (
    <div className="phone-compose">
      <div className="phone-compose-row">
        <input className="input" inputMode="tel" value={number} onChange={e => setNumber(e.target.value)} placeholder={t.number} aria-label={t.number} />
        <button className="btn" disabled={!valid || !!busy} onClick={() => void run("call")}>{busy === "call" ? t.working : t.dial}</button>
        <button className="btn" disabled={!!busy} onClick={() => void run("hangup")}>{busy === "hangup" ? t.working : t.hangup}</button>
      </div>
      <textarea className="input" rows={2} value={body} onChange={e => setBody(e.target.value)} placeholder={t.message} aria-label={t.message} maxLength={4000} />
      <div className="phone-compose-row end">
        {note && <span className={`phone-note${note.error ? " error" : ""}`} role="status">{note.text}</span>}
        <button className="btn primary" disabled={!valid || !body.trim() || !!busy} onClick={() => void run("sms")}>{busy === "sms" ? t.working : t.send}</button>
      </div>
      <p className="group-hint">{t.composeHint}</p>
    </div>
  );
}

// SMS, calls and contacts read live from the device; the Brain keeps no copy.
export function NodePhone({ node }: { node: Node }) {
  const t = useT().nodePhone;
  const [view, setView] = useState<View>("sms");
  const [filter, setFilter] = useState<Filter>("other");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState<Page>(blank);
  const [number, setNumber] = useState("");
  const compose = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  useEffect(() => { const id = setTimeout(() => setSearch(query.trim()), 300); return () => clearTimeout(id); }, [query]);

  async function load(more?: string) {
    const run = ++seq.current;
    const q = { ...(search && { query: search }), ...(more && { cursor: more }), limit: 30 };
    setPage(p => ({ ...(more ? p : blank), loading: true, error: undefined }));
    try {
      const result = view === "sms" ? await api.phoneSms(node.id, { ...q, ...(filter !== "all" && { category: filter }) })
        : view === "calls" ? await api.phoneCalls(node.id, q) : await api.phoneContacts(node.id, q);
      if (run !== seq.current) return;
      setPage(p => ({ items: more ? [...p.items, ...result.items] : result.items, next: result.nextCursor, loading: false }));
    } catch (err) {
      if (run !== seq.current) return;
      setPage(p => more ? { ...p, loading: false, error: (err as Error).message } : { items: [], loading: false, error: (err as Error).message });
    }
  }

  useEffect(() => { if (node.online) void load(); }, [node.id, node.online, view, filter, search]);

  function pick(value: string) {
    setNumber(value);
    compose.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  if (!node.online) return <Section title={t.title}><Empty title={t.offline} /></Section>;
  const empty = view === "sms" ? t.noSms : view === "calls" ? t.noCalls : t.noContacts;
  return (
    <Section title={t.title}>
      <div ref={compose}><Composer node={node} number={number} setNumber={setNumber} onSent={() => view === "sms" && void load()} /></div>
      <div className="phone-filters">
        <Tabs label={t.title} value={view} onChange={v => { setView(v); setQuery(""); setSearch(""); }}
          items={[{ id: "sms", label: t.sms }, { id: "calls", label: t.callLog }, { id: "contacts", label: t.contacts }]} />
        <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder={view === "contacts" ? t.searchContacts : t.search} aria-label={t.search} />
      </div>
      {view === "sms" && (
        <div className="seg phone-cats" role="radiogroup" aria-label={t.filter}>
          {(["other", "verification", "marketing", "all"] as const).map(id => (
            <button key={id} role="radio" aria-checked={filter === id} className={filter === id ? "active" : ""} onClick={() => setFilter(id)}>
              {id === "all" ? t.all : t.categories[id]}
            </button>
          ))}
        </div>
      )}
      {page.error && !page.items.length ? <Empty title={t.failed} hint={page.error} action={<button className="btn" onClick={() => void load()}>{t.retry}</button>} />
        : !page.items.length ? (page.loading ? <p className="group-hint">{t.loading}</p> : <Empty title={empty} />)
        : (
          <ul className="list">
            {page.items.map(row => view === "sms" ? <SmsRow key={row.id} sms={row as PhoneSms} onPick={pick} />
              : view === "calls" ? <CallRow key={row.id} call={row as PhoneCall} onPick={pick} />
              : <ContactRow key={row.id} contact={row as PhoneContact} onPick={pick} />)}
          </ul>
        )}
      {page.items.length > 0 && page.next && (
        <button className="btn phone-more" disabled={page.loading} onClick={() => void load(page.next)}>{page.loading ? t.loading : t.more}</button>
      )}
      {page.items.length > 0 && page.error && <p className="group-hint">{page.error}</p>}
    </Section>
  );
}
