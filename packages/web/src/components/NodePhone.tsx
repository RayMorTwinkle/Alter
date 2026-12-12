import { ChatText, Phone, PhoneIncoming, PhoneOutgoing, PhoneX } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { clock } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { Node, PhoneCall, PhoneCategory, PhoneSms } from "../types.ts";
import { Empty, ItemIcon, Section, Tabs } from "./Ui.tsx";

type View = "sms" | "calls";
type Filter = PhoneCategory | "all";
type Page<T> = { items: T[]; next?: string; error?: string; loading: boolean };

const blank = { items: [], loading: true };

function duration(sec: number) {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  return m < 60 ? `${m}:${String(sec % 60).padStart(2, "0")}` : `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
}

function SmsRow({ sms }: { sms: PhoneSms }) {
  const t = useT().nodePhone;
  return (
    <li className={`list-row phone-row${sms.category === "marketing" ? " quiet" : ""}`}>
      <ItemIcon icon={ChatText} state={sms.direction === "outgoing" || sms.read ? "off" : "on"} />
      <span className="list-main">
        <span className="list-title"><b>{sms.number}</b>{sms.direction === "outgoing" && <small>{t.sent}</small>}</span>
        <span className="phone-body">{sms.body}</span>
      </span>
      <span className="list-trail">
        {sms.category === "verification" && <span className="tag">{sms.code ?? t.categories.verification}</span>}
        {sms.category === "marketing" && <span className="tag muted">{t.categories.marketing}</span>}
        <small className="phone-time">{clock(sms.at)}</small>
      </span>
    </li>
  );
}

function CallRow({ call }: { call: PhoneCall }) {
  const t = useT().nodePhone;
  const missed = call.category === "missed" || call.category === "rejected" || call.category === "blocked";
  const icon = call.category === "outgoing" ? PhoneOutgoing : missed ? PhoneX : call.category === "incoming" ? PhoneIncoming : Phone;
  return (
    <li className="list-row">
      <ItemIcon icon={icon} state={call.category === "missed" ? "alert" : "off"} />
      <span className="list-main">
        <span className="list-title"><b>{call.name || call.number}</b>{call.name && <small>{call.number}</small>}</span>
        <span className="list-meta">{[t.calls[call.category], call.duration > 0 && duration(call.duration)].filter(Boolean).join(" · ")}</span>
      </span>
      <span className="list-trail"><small className="phone-time">{clock(call.at)}</small></span>
    </li>
  );
}

// SMS and call history read live from the device; the Brain keeps no copy.
export function NodePhone({ node }: { node: Node }) {
  const t = useT().nodePhone;
  const [view, setView] = useState<View>("sms");
  const [filter, setFilter] = useState<Filter>("other");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [sms, setSms] = useState<Page<PhoneSms>>(blank);
  const [calls, setCalls] = useState<Page<PhoneCall>>(blank);

  useEffect(() => { const id = setTimeout(() => setSearch(query.trim()), 300); return () => clearTimeout(id); }, [query]);

  async function load(more?: string) {
    const q = { ...(search && { query: search }), ...(more && { cursor: more }), limit: 30 };
    const fail = (err: unknown) => ({ items: [], loading: false, error: (err as Error).message });
    if (view === "sms") {
      setSms(p => ({ ...(more ? p : blank), loading: true, error: undefined }));
      try {
        const page = await api.phoneSms(node.id, { ...q, ...(filter !== "all" && { category: filter }) });
        setSms(p => ({ items: more ? [...p.items, ...page.items] : page.items, next: page.nextCursor, loading: false }));
      } catch (err) { setSms(more ? p => ({ ...p, loading: false, error: (err as Error).message }) : fail(err)); }
    } else {
      setCalls(p => ({ ...(more ? p : blank), loading: true, error: undefined }));
      try {
        const page = await api.phoneCalls(node.id, q);
        setCalls(p => ({ items: more ? [...p.items, ...page.items] : page.items, next: page.nextCursor, loading: false }));
      } catch (err) { setCalls(more ? p => ({ ...p, loading: false, error: (err as Error).message }) : fail(err)); }
    }
  }

  useEffect(() => { if (node.online) void load(); }, [node.id, node.online, view, filter, search]);

  const page: Page<PhoneSms | PhoneCall> = view === "sms" ? sms : calls;
  const tabs = <Tabs label={t.title} value={view} onChange={setView} items={[{ id: "sms", label: t.sms }, { id: "calls", label: t.callLog }]} />;

  if (!node.online) return <Section title={t.title}><Empty title={t.offline} /></Section>;
  return (
    <Section title={t.title} action={tabs}>
      <div className="phone-filters">
        {view === "sms" && (
          <div className="seg" role="radiogroup" aria-label={t.filter}>
            {(["other", "verification", "marketing", "all"] as const).map(id => (
              <button key={id} role="radio" aria-checked={filter === id} className={filter === id ? "active" : ""} onClick={() => setFilter(id)}>
                {id === "all" ? t.all : t.categories[id]}
              </button>
            ))}
          </div>
        )}
        <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder={t.search} aria-label={t.search} />
      </div>
      {page.error && !page.items.length ? <Empty title={t.failed} hint={page.error} action={<button className="btn" onClick={() => void load()}>{t.retry}</button>} />
        : !page.items.length ? (page.loading ? <p className="group-hint">{t.loading}</p> : <Empty title={view === "sms" ? t.noSms : t.noCalls} />)
        : (
          <ul className="list">
            {view === "sms" ? sms.items.map(s => <SmsRow key={s.id} sms={s} />) : calls.items.map(c => <CallRow key={c.id} call={c} />)}
          </ul>
        )}
      {page.items.length > 0 && page.next && (
        <button className="btn phone-more" disabled={page.loading} onClick={() => void load(page.next)}>{page.loading ? t.loading : t.more}</button>
      )}
      {page.items.length > 0 && page.error && <p className="group-hint">{page.error}</p>}
    </Section>
  );
}
