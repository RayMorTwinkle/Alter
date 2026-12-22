import { FileText, Waveform } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { useT } from "../i18n.tsx";
import { clock, duration } from "../format.ts";
import type { PluginGrantLedger, PluginRecord, PluginRecordInfo, PluginRecordType } from "../types.ts";
import { Empty, ItemIcon } from "./Ui.tsx";

const pageSize = 100;

// Everything plugins produced: recordings, call summaries, and whatever later plugins declare in their manifest.
// The labels come from that manifest, so nothing here knows a particular plugin.
export function PluginRecords({ pluginId, nodeId }: { pluginId?: string; nodeId?: string }) {
  const all = useT();
  const t = all.records;
  const [items, setItems] = useState<PluginRecordInfo[]>();
  const [types, setTypes] = useState<PluginRecordType[]>([]);
  const [days, setDays] = useState<number | "forever">(30);
  const [only, setOnly] = useState("");
  const [open, setOpen] = useState<string>();
  const [more, setMore] = useState(false);
  const [error, setError] = useState("");
  const plugin = pluginId ?? (only || undefined);

  async function load(offset = 0) {
    setError("");
    try {
      const page = await api.records({ pluginId: plugin, nodeId, offset });
      setItems(list => offset ? [...list ?? [], ...page.items] : page.items);
      setTypes(page.types);
      setDays(page.rawRetentionDays);
      setMore(page.items.length === pageSize);
    } catch (err) { setError((err as Error).message); }
  }
  useEffect(() => { void load(); }, [plugin, nodeId]);

  if (error && !items) return <Empty title={t.failed} hint={error} action={<button className="btn" onClick={() => void load()}>{t.retry}</button>} />;
  if (!items) return <p className="group-hint">{all.loading}</p>;
  return <div>
    <div className="records-bar">
      <p className="group-hint">{days === "forever" ? t.keepForever : t.keep(days)}</p>
      {!pluginId && types.length > 1 && (
        <select value={only} aria-label={t.filter} onChange={e => { setOnly(e.target.value); setOpen(undefined); }}>
          <option value="">{t.all}</option>
          {types.map(p => <option key={p.pluginId} value={p.pluginId}>{p.name}</option>)}
        </select>
      )}
    </div>
    {error && <p className="form-error">{error}</p>}
    {!items.length ? <Empty title={t.empty} hint={t.emptyHint} /> : (
      <ul className="list">
        {items.map(r => {
          const type = types.find(p => p.pluginId === r.pluginId);
          const kind = type?.records.find(k => k.kind === r.kind);
          const status = kind?.statuses.find(s => s.name === r.status);
          const key = r.pluginId + "/" + r.id;
          return (
            <li key={key}>
              <button className="list-row record-row" aria-expanded={open === key} onClick={() => setOpen(open === key ? undefined : key)}>
                <ItemIcon icon={r.format === "pcm48" ? Waveform : FileText} state={status?.failed ? "alert" : "off"} />
                <span className="list-main">
                  <span className="list-title"><b>{kind?.name ?? r.kind}</b>{!pluginId && type && <small>{type.name}</small>}</span>
                  <span className={`list-meta${status?.failed ? " alert" : ""}`}>
                    {/* 48 kHz mono PCM16 is 96,000 bytes a second. */}
                    {[clock(r.at), r.format === "pcm48" && duration(Math.round(r.bytes / 96000)), r.expired ? t.expired : status?.label ?? r.status].filter(Boolean).join(" · ")}
                  </span>
                </span>
              </button>
              {open === key && <RecordDetail info={r} fields={kind?.fields ?? []} onChanged={() => void load()} onGone={() => { setOpen(undefined); void load(); }} />}
            </li>
          );
        })}
      </ul>
    )}
    {more && <button className="text-btn load-older" onClick={() => void load(items.length)}>{t.more}</button>}
  </div>;
}

function RecordDetail({ info, fields, onChanged, onGone }: {
  info: PluginRecordInfo; fields: PluginRecordType["records"][number]["fields"]; onChanged: () => void; onGone: () => void;
}) {
  const t = useT().records;
  const [record, setRecord] = useState<PluginRecord>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { pluginId, id } = info;
  useEffect(() => {
    api.record(pluginId, id).then(setRecord, err => setError((err as Error).message));
  }, [pluginId, id, info.status]);
  async function act(run: () => Promise<unknown>, done: () => void) {
    setBusy(true);
    setError("");
    try { await run(); done(); } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  const texts = fields.flatMap(f => {
    const text = record?.raw[f.name];
    return typeof text === "string" && text ? [{ ...f, text }] : [];
  });
  const file = info.bytes > 0 && !info.expired;
  const url = api.recordAttachment(pluginId, id);
  return (
    <div className="list-detail record-detail">
      {file && (info.format === "pcm48" ? info.complete && <audio controls preload="none" src={url} /> : <a className="text-btn" href={url}>{t.download}</a>)}
      {texts.map((f, i) => i === 0
        ? <p key={f.name} className="record-lead">{f.text}</p>
        : <details key={f.name}><summary>{f.label}</summary><p className="record-text">{f.text}</p></details>)}
      {record && !texts.length && !info.expired && <p className="group-hint">{t.noText}</p>}
      {info.expired && <p className="group-hint">{t.expiredHint}</p>}
      {info.thread && <RecordCalls thread={info.thread} />}
      <span className="record-actions">
        {!info.expired && record?.actions.map(a =>
          <button key={a.name} className="text-btn" disabled={busy} onClick={() => void act(() => api.recordAction(pluginId, a.route), onChanged)}>{a.label}</button>)}
        <button className="text-btn danger" disabled={busy}
          onClick={() => { if (confirm(t.confirmDelete)) void act(() => api.deleteRecord(pluginId, id), onGone); }}>{t.remove}</button>
      </span>
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}

// What it took to make this: the model and speech calls of the same call or conversation, read when unfolded.
function RecordCalls({ thread }: { thread: string }) {
  const all = useT();
  const t = all.records;
  const g = all.pluginGrants;
  const [items, setItems] = useState<PluginGrantLedger["items"]>();
  return (
    <details onToggle={e => { if (e.currentTarget.open && !items) api.pluginGrantLedger(undefined, 100, thread).then(p => setItems(p.items), () => setItems([])); }}>
      <summary>{t.calls}</summary>
      {items && (items.length ? (
        <ul className="record-calls">
          {items.map(e => <li key={e.id}>
            <time>{clock(e.at)}</time><span>{g.names[e.capability] ?? e.capability}</span>
            <span className={e.errorCode ? "alert" : ""}>{e.errorCode ? t.errors[e.errorCode] ?? e.errorCode : t.ok}</span>
          </li>)}
        </ul>
      ) : <p className="group-hint">{t.noCalls}</p>)}
    </details>
  );
}
