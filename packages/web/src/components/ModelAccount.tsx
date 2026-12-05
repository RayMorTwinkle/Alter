import { useEffect, useState } from "react";
import { gatewayApi } from "../api.ts";
import { compactNumber } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { GatewayModel } from "../types.ts";

// The account's model source (Alter's plan or the user's own key) and this month's usage against the quota.
export function ModelAccount() {
  const t = useT().gw.model;
  const [model, setModel] = useState<GatewayModel | null>(null);
  const [form, setForm] = useState<{ baseUrl: string; apiKey: string; model: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { gatewayApi.model().then(setModel, err => setError((err as Error).message)); }, []);

  async function run(work: () => Promise<GatewayModel>) {
    setBusy(true);
    setError("");
    try { setModel(await work()); setForm(null); }
    catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  if (!model) return error ? <p className="form-error">{error}</p> : null;

  const { usage, quota } = model;
  const used = usage.inputTokens + usage.outputTokens;
  const share = quota ? Math.min(used / quota, 1) : null;
  const ready = form && /^https?:\/\/\S+$/.test(form.baseUrl.trim()) && form.apiKey.trim() && form.model.trim();

  return (
    <div className="model-account">
      <div className="model-source">
        <b>{model.mode === "own" ? t.own : t.plan}</b>
        <small>{model.mode === "own" ? t.ownHint : t.planHint}</small>
        {model.own && <code>{model.own.baseUrl} · {model.own.model} · {t.keyHint(model.own.keyHint)}</code>}
      </div>

      <div className="model-usage">
        <span className="settings-hint">{t.month(usage.month)}</span>
        <div className="model-usage-line">
          <b>{t.used(compactNumber(used))}</b>
          <span>{model.mode === "own" || quota === null ? t.unlimited : t.of(compactNumber(quota))} · {t.requests(usage.requests)}</span>
        </div>
        {share !== null && model.mode === "plan" && (
          <div className={`meter${share >= 1 ? " over" : share >= 0.9 ? " near" : ""}`} role="meter"
            aria-valuemin={0} aria-valuemax={quota!} aria-valuenow={used}><i style={{ width: `${share * 100}%` }} /></div>
        )}
        {share !== null && model.mode === "plan" && share >= 0.9 && <p className={share >= 1 ? "form-error" : "settings-hint"}>{share >= 1 ? t.over : t.near}</p>}
        {usage.byModel.length > 1 && (
          <table className="model-table">
            <thead><tr><th>{t.byModel}</th><th>{t.input}</th><th>{t.output}</th></tr></thead>
            <tbody>{usage.byModel.map(row => (
              <tr key={row.model}><td><code>{row.model}</code></td><td>{compactNumber(row.inputTokens)}</td><td>{compactNumber(row.outputTokens)}</td></tr>
            ))}</tbody>
          </table>
        )}
      </div>

      {form ? (
        <form className="model-form" onSubmit={event => { event.preventDefault(); if (ready && !busy) void run(() => gatewayApi.saveModel({ baseUrl: form.baseUrl.trim(), apiKey: form.apiKey.trim(), model: form.model.trim() })); }}>
          <label>{t.baseUrl}<input value={form.baseUrl} placeholder={t.baseUrlPlaceholder} autoComplete="off" onChange={e => setForm({ ...form, baseUrl: e.target.value })} /></label>
          <label>{t.apiKey}<input type="password" value={form.apiKey} autoComplete="off" onChange={e => setForm({ ...form, apiKey: e.target.value })} /></label>
          <label>{t.modelId}<input value={form.model} placeholder={t.modelPlaceholder} autoComplete="off" onChange={e => setForm({ ...form, model: e.target.value })} /></label>
          <p className="settings-hint">{t.formHint}</p>
          <div className="form-actions">
            <button className="btn primary" disabled={!ready || busy}>{busy ? t.saving : t.save}</button>
            <button type="button" className="text-btn" disabled={busy} onClick={() => { setForm(null); setError(""); }}>{t.cancel}</button>
          </div>
        </form>
      ) : model.mode === "own"
        ? <button className="text-btn" disabled={busy} onClick={() => { if (confirm(t.removeConfirm)) void run(() => gatewayApi.removeModel()); }}>{t.remove}</button>
        : <button className="btn" onClick={() => setForm({ baseUrl: "", apiKey: "", model: "" })}>{t.useOwn}</button>}
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}
