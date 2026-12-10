import { useEffect, useState } from "react";
import { gatewayApi } from "../api.ts";
import { clock, compactNumber } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { Allowance, GatewayModel } from "../types.ts";
import { SettingRow } from "./Ui.tsx";

// When a reset lands on the next local midnight, say so plainly instead of a clock time.
function resetText(t: ReturnType<typeof useT>["gw"]["model"], allowance: Allowance) {
  const at = allowance.resetsAt!;
  if (allowance.plan === "trial-first-day") return t.firstDayEnds(clock(at));
  if (allowance.plan === "stage") return t.stageEnds(clock(at));
  const reset = new Date(at), midnight = new Date();
  midnight.setHours(24, 0, 0, 0);
  return Math.abs(reset.getTime() - midnight.getTime()) < 60_000 ? t.resetsTomorrow : t.resetsAt(clock(at));
}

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
  // Daily and trial plans are shown as today's allowance; a monthly quota keeps the month view.
  const day = model.mode === "plan" && model.allowance.limit != null && model.allowance.plan !== "monthly" ? model.allowance : null;
  const used = day ? day.used : usage.inputTokens + usage.outputTokens;
  const share = day ? Math.min(day.used / day.limit!, 1) : quota ? Math.min(used / quota, 1) : null;
  const ready = form && /^https?:\/\/\S+$/.test(form.baseUrl.trim()) && form.apiKey.trim() && form.model.trim();

  const meterClass = share === null ? "" : share >= 1 ? " over" : share >= 0.9 ? " near" : "";
  return (
    <div className="model-account">
      <ul className="list">
        <SettingRow title={model.mode === "own" ? t.own : t.plan}
          hint={<>{model.mode === "own" ? t.ownHint : day ? t.planDailyHint : t.planHint}{model.own && <><br /><span className="mono">{model.own.baseUrl} · {model.own.model} · {t.keyHint(model.own.keyHint)}</span></>}</>}>
          {!form && (model.mode === "own"
            ? <button className="btn quiet" disabled={busy} onClick={() => { if (confirm(t.removeConfirm)) void run(() => gatewayApi.removeModel()); }}>{t.remove}</button>
            : <button className="btn" onClick={() => setForm({ baseUrl: "", apiKey: "", model: "" })}>{t.useOwn}</button>)}
        </SettingRow>
        <SettingRow title={day ? (day.plan === "trial-first-day" ? t.firstDayLeft : day.plan === "stage" ? t.stageLeft : t.left)(compactNumber(day.remaining ?? 0)) : t.used(compactNumber(used))}
          hint={day ? [day.planName, day.stageLabel, day.resetsAt !== null && resetText(t, day)].filter(Boolean).join(" · ")
            : `${t.month(usage.month)} · ${model.mode === "own" || quota === null ? t.unlimited : t.of(compactNumber(quota))} · ${t.requests(usage.requests)}`}>
          {share !== null && model.mode === "plan" && (
            <span className={`usage-meter${meterClass}`}>
              <span className="meter-text">{Math.round(share * 100)}%</span>
              <span className="meter-bar"><i className={share >= 0.9 ? "hot" : ""} style={{ width: `${share * 100}%` }} /></span>
            </span>
          )}
        </SettingRow>
        {/* The per-model split is monthly; next to today's allowance it would read as today's. */}
        {!day && usage.byModel.length > 1 && usage.byModel.map(row => (
          <li key={row.model} className="list-row">
            <span className="list-main"><span className="list-title"><b className="mono">{row.model}</b></span>
              <span className="list-meta">{t.input} {compactNumber(row.inputTokens)} · {t.output} {compactNumber(row.outputTokens)}</span></span>
          </li>
        ))}
      </ul>
      {share !== null && model.mode === "plan" && share >= 0.9 && <p className={share >= 1 ? "form-error" : "group-hint"}>{share >= 1 ? (day ? t.dayOver : t.over) : (day ? t.dayNear : t.near)}</p>}
      {form && (
        <form className="form card" onSubmit={event => { event.preventDefault(); if (ready && !busy) void run(() => gatewayApi.saveModel({ baseUrl: form.baseUrl.trim(), apiKey: form.apiKey.trim(), model: form.model.trim() })); }}>
          <label className="field"><span>{t.baseUrl}</span><input type="text" value={form.baseUrl} placeholder={t.baseUrlPlaceholder} autoComplete="off" onChange={e => setForm({ ...form, baseUrl: e.target.value })} /></label>
          <label className="field"><span>{t.apiKey}</span><input type="password" value={form.apiKey} autoComplete="off" onChange={e => setForm({ ...form, apiKey: e.target.value })} /></label>
          <label className="field"><span>{t.modelId}</span><input type="text" value={form.model} placeholder={t.modelPlaceholder} autoComplete="off" onChange={e => setForm({ ...form, model: e.target.value })} /></label>
          <p className="group-hint">{t.formHint}</p>
          <div className="form-actions">
            <button className="btn primary" disabled={!ready || busy}>{busy ? t.saving : t.save}</button>
            <button type="button" className="btn quiet" disabled={busy} onClick={() => { setForm(null); setError(""); }}>{t.cancel}</button>
          </div>
        </form>
      )}
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}
