import { CaretDown, CaretRight, Coins, Plus, ShieldCheck, Ticket, User, X } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { gatewayApi, peek } from "../api.ts";
import { clock, compactNumber } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { GatewayAdminUser, GatewayInvite, GatewayMode, GatewayPlan, GatewaySettings, GatewayUsage, PlanStage } from "../types.ts";
import { Sheet } from "./Sheets.tsx";
import { Empty, ItemIcon, Section, SettingRow, Switch } from "./Ui.tsx";

const megabytes = (bytes: number | null) => bytes == null ? "—" : `${Math.round(bytes / 1048576)} MB`;
type UserUsage = GatewayUsage["users"][number];

// "2M", "500k" or a plain integer; blank means unlimited. Returns undefined when the input is not a quota.
export function parseQuota(input: string): number | null | undefined {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([km]?)\s*$/i.exec(input);
  if (!input.trim()) return null;
  if (!match) return undefined;
  const value = Number(match[1]) * ({ k: 1e3, m: 1e6 }[match[2]!.toLowerCase() as "k" | "m"] ?? 1);
  return Number.isSafeInteger(Math.round(value)) ? Math.round(value) : undefined;
}

type Admin = ReturnType<typeof useT>["admin"];

// 3_000_000 -> "300 萬"; amounts below ten thousand stay plain.
function amount(n: number, s: Admin["summary"]) {
  return n >= 10_000 ? `${Number((n / 10_000).toFixed(1))} ${s.wan}` : String(n);
}
// A day reads better than "24 小時" only from two days on.
const span = (hours: number, s: Admin["summary"]) => hours % 24 === 0 && hours >= 48 ? `${hours / 24} ${s.days}` : `${hours} ${s.hours}`;

// "首 24 小時共 300 萬 → 15 天每天 100 萬 → 之後每天 30 萬"
export function planSummary(plan: GatewayPlan, a: Admin) {
  const s = a.summary;
  if (plan.stages.length === 1 && plan.stages[0]!.limit === null) return s.unlimitedPlan;
  return plan.stages.map((stage, index) => {
    const when = stage.hours === null ? (index ? s.after : "") : (index ? "" : s.first + " ") + span(stage.hours, s);
    const limit = stage.limit === null ? s.unlimited : amount(stage.limit, s);
    return when + ({ stage: s.total, day: s.day, month: s.month } as const)[stage.window] + " " + limit;
  }).join(" → ");
}

const failingOf = (user: GatewayAdminUser) => user.instance.status === "backoff" || user.instance.status === "unavailable";

function Meter({ used, quota }: { used: number; quota: number | null }) {
  const ratio = quota ? Math.min(1, used / quota) : 0;
  return (
    <span className="usage-meter" title={quota ? `${Math.round(ratio * 100)}%` : undefined}>
      <span className="meter-text">{compactNumber(used)}{quota !== null && <small> / {compactNumber(quota)}</small>}</span>
      {quota !== null && <span className="meter-bar"><i className={ratio >= 0.9 ? "hot" : ""} style={{ width: `${ratio * 100}%` }} /></span>}
    </span>
  );
}

function UserRow({ user, usage, onOpen }: { user: GatewayAdminUser; usage?: UserUsage; onOpen: () => void }) {
  const t = useT().gw;
  const failing = failingOf(user);
  return (
    <li>
      <button className="list-row" onClick={onOpen}>
        <ItemIcon icon={user.role === "admin" ? ShieldCheck : User} state={failing ? "alert" : user.disabled ? "off" : user.instance.status === "running" ? "on" : "off"} />
        <span className="list-main">
          <span className="list-title">
            <b>{user.username}</b>
            {user.role === "admin" && <small>{t.role.admin}</small>}
            {user.disabled && <small>{t.disabled}</small>}
            {usage?.mode === "own" && <small>{t.ownKey}</small>}
          </span>
          <span className="list-meta">
            {user.brain && <>{`Brain ${t.brain[user.brain]}`} · </>}
            <span className={failing ? "alert" : ""}>{t.instance[user.instance.status]}</span>
            {` · ${t.lastLogin} ${user.lastLoginAt ? clock(user.lastLoginAt) : t.never}`}
          </span>
        </span>
        <span className="list-trail">
          {usage && (usage.mode === "own"
            ? <Meter used={usage.inputTokens + usage.outputTokens} quota={null} />
            : <Meter used={usage.allowance.used} quota={usage.allowance.limit} />)}
          <CaretRight className="row-caret" />
        </span>
      </button>
    </li>
  );
}

// Everything an admin can do to one account, in one drawer.
function UserSheet({ user, usage, self, plans, defaultPlan, onChange, onClose }: {
  user: GatewayAdminUser; usage?: UserUsage; self: boolean; plans: GatewayPlan[]; defaultPlan?: GatewayPlan;
  onChange: (next: GatewayAdminUser) => void; onClose: () => void;
}) {
  const t = useT().gw;
  const a = useT().admin;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [password, setPassword] = useState("");
  async function run(work: () => Promise<GatewayAdminUser | void>, done?: string) {
    setBusy(true);
    setError("");
    setNote("");
    try { const next = await work(); if (next) onChange(next); if (done) setNote(done); }
    catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  const failing = failingOf(user);
  const used = usage ? usage.inputTokens + usage.outputTokens : 0;
  const allowance = usage?.mode === "plan" ? usage.allowance : undefined;
  return (
    <Sheet title={user.username} onClose={onClose}>
      <Section title={a.instance}>
        <ul className="list">
          <SettingRow title={t.instance[user.instance.status]}
            hint={[user.brain && `Brain ${t.brain[user.brain]}`, `${a.memory} ${megabytes(user.instance.rss)}`,
              `${t.lastLogin} ${user.lastLoginAt ? clock(user.lastLoginAt) : t.never}`].filter(Boolean).join(" · ")}>
            {user.instance.managed && <button className="btn" disabled={busy} onClick={() => void run(() => gatewayApi.restartUser(user.id), a.restarted)}>{t.restart}</button>}
          </SettingRow>
        </ul>
        {failing && <p className="form-error">{a.failing}</p>}
      </Section>
      {usage && (
        <Section title={a.usage} hint={usage.mode === "own" ? a.ownHint : undefined}>
          <ul className="list">
            <SettingRow title={t.model.used(compactNumber(used))} hint={[t.model.requests(usage.requests),
              allowance && [allowance.planName, allowance.stageLabel, allowance.limit === null ? t.model.unlimited : t.model.of(compactNumber(allowance.limit))].filter(Boolean).join(" · ")].filter(Boolean).join(" · ")}>
              {allowance ? <Meter used={allowance.used} quota={allowance.limit} /> : <Meter used={used} quota={null} />}
            </SettingRow>
          </ul>
        </Section>
      )}
      {user.role !== "admin" && plans.length > 0 && (
        <Section title={a.userPlan}>
          <ul className="list">
            <SettingRow title={plans.find(plan => plan.id === user.planId)?.name ?? a.followDefault(defaultPlan?.name ?? "—")}
              hint={planSummary(plans.find(plan => plan.id === user.planId) ?? defaultPlan ?? plans[0]!, a)}>
              <select className="setting-input" value={user.planId ?? ""} disabled={busy}
                onChange={e => void run(() => gatewayApi.updateUser(user.id, { planId: e.target.value || null }), a.saved)}>
                <option value="">{a.followDefault(defaultPlan?.name ?? "—")}</option>
                {plans.map(plan => <option key={plan.id} value={plan.id}>{plan.name}</option>)}
              </select>
            </SettingRow>
          </ul>
        </Section>
      )}
      <Section title={a.account}>
        <ul className="list">
          <SettingRow title={t.resetPassword} hint={t.newPassword}>
            <span className="inline-form">
              <input type="password" className="setting-input" value={password} autoComplete="new-password" onChange={e => setPassword(e.target.value)} />
              <button className="btn" disabled={busy || password.length < 8}
                onClick={() => void run(() => gatewayApi.updateUser(user.id, { password }), a.passwordSet).then(() => setPassword(""))}>{a.save}</button>
            </span>
          </SettingRow>
          {/* The founding admin is bound to the production instance and cannot be disabled. */}
          {!self && (user.role === "user" || user.instance.managed) && (
            <SettingRow title={a.enabled} hint={user.disabled ? a.disabledHint : a.enabledHint}>
              <Switch checked={!user.disabled} disabled={busy} label={a.enabled}
                onChange={on => void run(() => gatewayApi.updateUser(user.id, { disabled: !on }))} />
            </SettingRow>
          )}
        </ul>
      </Section>
      {note && <p className="group-hint ok">{note}</p>}
      {error && <p className="form-error">{error}</p>}
    </Sheet>
  );
}

// The inverse of parseQuota for round amounts: 3_000_000 -> "3M", 300_000 -> "300K".
const quotaText = (n: number) => n % 1e6 === 0 ? `${n / 1e6}M` : n % 1e3 === 0 ? `${n / 1e3}K` : String(n);

type StageRow = { amount: string; unit: "hours" | "days"; window: PlanStage["window"]; limit: string };

const toRow = (stage: PlanStage): StageRow => ({
  amount: stage.hours === null ? "" : String(stage.hours % 24 === 0 && stage.hours >= 48 ? stage.hours / 24 : stage.hours),
  unit: stage.hours !== null && !(stage.hours % 24 === 0 && stage.hours >= 48) ? "hours" : "days",
  window: stage.window, limit: stage.limit === null ? "" : quotaText(stage.limit),
});

// Every stage but the last needs a length; the last one runs forever.
function toStages(rows: StageRow[]): PlanStage[] | undefined {
  const stages: PlanStage[] = [];
  for (const [index, row] of rows.entries()) {
    const last = index === rows.length - 1;
    const n = Number(row.amount);
    if (!last && !(n > 0 && Number.isInteger(n))) return;
    const limit = parseQuota(row.limit);
    if (limit === undefined) return;
    stages.push({ hours: last ? null : n * (row.unit === "days" ? 24 : 1), window: row.window, limit });
  }
  return stages;
}

function PlanSheet({ plan, isDefault, inUse, onSaved, onDefault, onDeleted, onClose }: {
  plan?: GatewayPlan; isDefault: boolean; inUse: boolean; onSaved: (plan: GatewayPlan) => void;
  onDefault: () => Promise<void>; onDeleted: () => void; onClose: () => void;
}) {
  const a = useT().admin;
  const [name, setName] = useState(plan?.name ?? "");
  const [rows, setRows] = useState<StageRow[]>(() => plan?.stages.map(toRow) ?? [{ amount: "", unit: "days", window: "month", limit: "10M" }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (index: number, patch: Partial<StageRow>) => setRows(list => list.map((row, i) => i === index ? { ...row, ...patch } : row));
  async function run(work: () => Promise<void>) {
    setBusy(true); setError("");
    try { await work(); } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  function save() {
    const stages = toStages(rows);
    if (!name.trim() || !stages) { setError(a.planInvalid); return; }
    const body = { name: name.trim(), stages };
    void run(async () => onSaved(await (plan ? gatewayApi.updatePlan(plan.id, body) : gatewayApi.createPlan(body))));
  }
  const preview = toStages(rows);
  return (
    <Sheet title={plan?.name ?? a.newPlan} onClose={onClose}>
      <div className="form">
        <label className="field"><span>{a.planName}</span><input type="text" value={name} onChange={e => setName(e.target.value)} /></label>
        <p className="group-hint">{a.stagesHint}</p>
        <ol className="plan-stages">
          {rows.map((row, index) => {
            const last = index === rows.length - 1;
            return (
              <li key={index} className="plan-stage">
                <span className="plan-stage-no">{index + 1}</span>
                <label className="field"><span>{a.duration}</span>
                  {last ? <span className="plan-forever">{a.forever}</span> : (
                    <span className="inline-form">
                      <input type="number" min={1} inputMode="numeric" value={row.amount} onChange={e => set(index, { amount: e.target.value })} />
                      <select value={row.unit} onChange={e => set(index, { unit: e.target.value as StageRow["unit"] })}>
                        <option value="days">{a.daysUnit}</option><option value="hours">{a.hoursUnit}</option>
                      </select>
                    </span>
                  )}
                </label>
                <label className="field"><span>{a.limit}</span>
                  <span className="inline-form">
                    <select value={row.window} onChange={e => set(index, { window: e.target.value as PlanStage["window"] })}>
                      {(["stage", "day", "month"] as const).map(w => <option key={w} value={w}>{a.windows[w]}</option>)}
                    </select>
                    <input type="text" value={row.limit} placeholder={a.limitPlaceholder} onChange={e => set(index, { limit: e.target.value })} />
                  </span>
                </label>
                {rows.length > 1 && <button type="button" className="icon-btn" title={a.removeStage} aria-label={a.removeStage}
                  onClick={() => setRows(list => list.filter((_, i) => i !== index))}><X /></button>}
              </li>
            );
          })}
        </ol>
        <button type="button" className="text-btn" onClick={() => setRows(list => [...list.slice(0, -1), { ...list.at(-1)!, amount: list.at(-1)!.amount || "1" }, { amount: "", unit: "days", window: "day", limit: "" }])}>
          <Plus /> {a.addStage}
        </button>
        {preview && name.trim() && <p className="group-hint">{planSummary({ id: "", name, stages: preview }, a)}</p>}
        {error && <p className="form-error">{error}</p>}
        <div className="form-actions">
          <button type="button" className="btn primary" disabled={busy} onClick={save}>{a.save}</button>
          {plan && !isDefault && <button type="button" className="btn" disabled={busy} onClick={() => void run(onDefault)}>{a.setDefault}</button>}
          {plan && !isDefault && !inUse && <button type="button" className="btn quiet" disabled={busy}
            onClick={() => { if (confirm(a.deleteConfirm(plan.name))) void run(async () => { await gatewayApi.deletePlan(plan.id); onDeleted(); }); }}>{a.deletePlan}</button>}
        </div>
      </div>
    </Sheet>
  );
}

function inviteState(invite: GatewayInvite, t: ReturnType<typeof useT>["gw"], users: GatewayAdminUser[]) {
  if (invite.maxUses === 1 && invite.usedBy) return t.used(users.find(user => user.id === invite.usedBy)?.username ?? invite.usedBy);
  const usage = invite.maxUses > 1 ? t.usage(invite.uses, invite.maxUses) + " · " : "";
  if (invite.revoked) return usage + t.revoked;
  if (invite.expiresAt < Date.now()) return usage + t.expired;
  return usage + (invite.uses < invite.maxUses ? `${t.expires} ${clock(invite.expiresAt)}` : "");
}

function InviteForm({ onCreate }: { onCreate: (days: number, slots: number, code?: string) => Promise<void> }) {
  const t = useT().gw;
  const [days, setDays] = useState(7);
  const [slots, setSlots] = useState(1);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <form className="form" onSubmit={async event => {
      event.preventDefault();
      setBusy(true); setError("");
      try { await onCreate(days, slots, code.trim() || undefined); } catch (err) { setError((err as Error).message); }
      finally { setBusy(false); }
    }}>
      <p className="group-hint">{t.invitesHint}</p>
      <label className="field"><span>{t.days}</span>
        <select value={days} onChange={event => setDays(Number(event.target.value))}>{[1, 7, 30, 365].map(n => <option key={n} value={n}>{n}</option>)}</select>
      </label>
      <label className="field"><span>{t.slots}</span>
        <select value={slots} onChange={event => setSlots(Number(event.target.value))}>{[1, 3, 5, 10].map(n => <option key={n} value={n}>{n}</option>)}</select>
      </label>
      <label className="field"><span>{t.invite}</span><input type="text" value={code} placeholder={t.customCode} onChange={event => setCode(event.target.value)} /></label>
      {error && <p className="form-error">{error}</p>}
      <div className="form-actions"><button type="submit" className="btn primary" disabled={busy}>{t.newInvite}</button></div>
    </form>
  );
}

export function AdminPanel({ selfId }: { selfId: string }) {
  const t = useT().gw;
  const a = useT().admin;
  const [users, setUsers] = useState<GatewayAdminUser[] | null>(() => peek<GatewayAdminUser[]>("/gateway/admin/users") ?? null);
  const [invites, setInvites] = useState<GatewayInvite[]>(() => peek<GatewayInvite[]>("/gateway/admin/invites") ?? []);
  const [usage, setUsage] = useState<GatewayUsage | null>(() => peek<GatewayUsage>("/gateway/admin/usage") ?? null);
  const [openUser, setOpenUser] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [showClosed, setShowClosed] = useState(false);
  const [copied, setCopied] = useState("");
  const [error, setError] = useState("");
  const [mode, setMode] = useState<GatewayMode | null>(() => peek<{ mode: GatewayMode }>("/gateway/admin/mode")?.mode ?? null);
  const [confirmMulti, setConfirmMulti] = useState(false);
  const [plans, setPlans] = useState<GatewayPlan[]>(() => peek<GatewayPlan[]>("/gateway/admin/plans") ?? []);
  const [settings, setSettings] = useState<GatewaySettings | null>(() => peek<GatewaySettings>("/gateway/admin/settings") ?? null);
  const [openPlan, setOpenPlan] = useState<string | null>(null);
  const load = () => {
    gatewayApi.plans().then(setPlans, () => {});
    gatewayApi.settings().then(setSettings, () => {});
    gatewayApi.mode().then(next => setMode(next.mode), () => setMode("multi"));
    gatewayApi.users().then(setUsers, err => setError((err as Error).message));
    gatewayApi.usage().then(setUsage, () => {});
    gatewayApi.invites().then(setInvites, () => {});
  };
  useEffect(load, []);
  // Instance memory and status move on their own.
  useEffect(() => {
    const timer = setInterval(() => {
      gatewayApi.users().then(setUsers, () => {});
      gatewayApi.usage().then(setUsage, () => {});
    }, 10_000);
    return () => clearInterval(timer);
  }, []);

  async function changeMode(next: GatewayMode) {
    try { setMode((await gatewayApi.setMode(next)).mode); setConfirmMulti(false); }
    catch (err) { setError((err as Error).message); }
  }
  async function saveSettings(patch: Partial<GatewaySettings>) {
    try { setSettings(await gatewayApi.saveSettings(patch)); }
    catch (err) { setError((err as Error).message); }
  }
  async function copy(code: string) {
    await navigator.clipboard.writeText(`${location.origin}/app?invite=${encodeURIComponent(code)}`).catch(() => {});
    setCopied(code);
  }
  async function revoke(code: string) {
    try { await gatewayApi.revokeInvite(code); setInvites(list => list.map(item => item.code === code ? { ...item, revoked: true } : item)); }
    catch (err) { setError((err as Error).message); }
  }
  const isOpen = (invite: GatewayInvite) => invite.uses < invite.maxUses && !invite.revoked && invite.expiresAt > Date.now();
  const sorted = [...invites].sort((x, y) => y.createdAt - x.createdAt);
  const live = sorted.filter(isOpen);
  const done = sorted.filter(invite => !isOpen(invite));
  const usageOf = (id: string) => usage?.users.find(u => u.id === id);
  const total = usage?.users.reduce((n, u) => n + u.inputTokens + u.outputTokens, 0) ?? 0;
  const running = users?.filter(u => u.instance.status === "running").length ?? 0;
  const failing = users?.filter(failingOf).length ?? 0;
  const selected = users?.find(u => u.id === openUser);
  const defaultPlan = plans.find(plan => plan.id === settings?.defaultPlanId);
  const planUsers = (id: string) => users?.filter(u => u.role !== "admin" && (u.planId ?? settings?.defaultPlanId) === id).length ?? 0;
  const editing = openPlan === "new" ? undefined : plans.find(plan => plan.id === openPlan);
  const inviteOnly = settings?.registration !== "open";
  const inviteRow = (invite: GatewayInvite) => (
    <li key={invite.code} className="list-row">
      <ItemIcon icon={Ticket} state={isOpen(invite) ? "on" : "off"} />
      <span className="list-main">
        <span className="list-title"><b className="mono">{invite.code}</b></span>
        <span className="list-meta">{inviteState(invite, t, users ?? [])}</span>
      </span>
      {isOpen(invite) && (
        <span className="list-trail">
          <button className="btn" onClick={() => void copy(invite.code)}>{copied === invite.code ? t.copied : t.copyLink}</button>
          <span className="row-actions"><button className="icon-btn" title={t.revoke} aria-label={t.revoke} onClick={() => void revoke(invite.code)}><X /></button></span>
        </span>
      )}
    </li>
  );

  return (
    <>
      {error && <p className="form-error">{error}</p>}
      <div className="stat-cards">
        <div className="stat-card"><span>{a.users}</span><b>{users?.length ?? "—"}</b><small>{a.running(running)}</small></div>
        <div className="stat-card"><span>{usage ? t.model.month(usage.month) : a.monthUsage}</span><b>{compactNumber(total)}</b><small>tokens</small></div>
        <div className={`stat-card${failing ? " alert" : ""}`}><span>{a.health}</span><b>{failing ? a.failingCount(failing) : a.healthy}</b><small>{a.instances}</small></div>
        {mode === "multi" && <div className="stat-card"><span>{t.invites}</span><b>{live.length}</b><small>{a.openInvites}</small></div>}
      </div>
      {mode && (
        <Section>
          <ul className="list">
            <SettingRow title={t.multi} hint={mode === "multi" ? t.multiHint : t.singleHint}>
              <Switch checked={mode === "multi"} label={t.multi}
                onChange={next => next ? setConfirmMulti(true) : void changeMode("single")} />
            </SettingRow>
            {mode === "multi" && settings && (
              <SettingRow title={a.registration} hint={inviteOnly ? a.registrationInvite : a.registrationOpen}>
                <Switch checked={!inviteOnly} label={a.registration} onChange={open => void saveSettings({ registration: open ? "open" : "invite" })} />
              </SettingRow>
            )}
          </ul>
        </Section>
      )}
      <Section title={t.users} count={users?.length}>
        {!users && !error && <p className="empty">…</p>}
        {users && (
          <ul className="list">
            {users.map(user => <UserRow key={user.id} user={user} usage={usageOf(user.id)} onOpen={() => setOpenUser(user.id)} />)}
          </ul>
        )}
      </Section>
      {mode === "multi" && plans.length > 0 && (
        <Section title={a.plans} count={plans.length} hint={a.plansLead}
          action={<button className="btn" onClick={() => setOpenPlan("new")}><Plus /> {a.newPlan}</button>}>
          <ul className="list">
            {plans.map(plan => (
              <li key={plan.id}>
                <button className="list-row" onClick={() => setOpenPlan(plan.id)}>
                  <ItemIcon icon={Coins} state={plan.id === settings?.defaultPlanId ? "on" : "off"} />
                  <span className="list-main">
                    <span className="list-title"><b>{plan.name}</b>{plan.id === settings?.defaultPlanId && <small>{a.isDefault}</small>}</span>
                    <span className="list-meta">{planSummary(plan, a)}</span>
                  </span>
                  <span className="list-trail"><span className="muted">{a.planUsers(planUsers(plan.id))}</span><CaretRight className="row-caret" /></span>
                </button>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {mode === "multi" && (inviteOnly || live.length > 0) && <Section title={t.invites} count={live.length || undefined} hint={a.invitesLead}
        action={<button className="btn" onClick={() => setCreating(true)}><Plus /> {t.newInvite}</button>}>
        {live.length ? <ul className="list">{live.map(inviteRow)}</ul> : <Empty title={t.noInvites} />}
        {done.length > 0 && (
          <>
            <button className="text-btn fold-toggle" onClick={() => setShowClosed(!showClosed)}>
              {showClosed ? <CaretDown /> : <CaretRight />}{t.closedInvites(done.length)}
            </button>
            {showClosed && <ul className="list dimmed">{done.map(inviteRow)}</ul>}
          </>
        )}
      </Section>}
      {confirmMulti && (
        <Sheet title={t.multiConfirmTitle} onClose={() => setConfirmMulti(false)}>
          <p className="sheet-text">{t.multiConfirm}</p>
          <p className="sheet-text muted">{t.multiOff}</p>
          <div className="form-actions">
            <button className="btn primary" onClick={() => void changeMode("multi")}>{t.multiAgree}</button>
            <button className="btn" onClick={() => setConfirmMulti(false)}>{t.hubCancel}</button>
          </div>
        </Sheet>
      )}
      {selected && (
        <UserSheet key={selected.id} user={selected} usage={usageOf(selected.id)} self={selected.id === selfId}
          plans={mode === "multi" ? plans : []} defaultPlan={defaultPlan} onClose={() => setOpenUser(null)}
          onChange={next => {
            setUsers(list => list?.map(item => item.id === next.id ? next : item) ?? null);
            gatewayApi.usage().then(setUsage, () => {});
          }} />
      )}
      {openPlan && (
        <PlanSheet key={openPlan} plan={editing} isDefault={editing?.id === settings?.defaultPlanId} inUse={!!editing && planUsers(editing.id) > 0}
          onClose={() => setOpenPlan(null)}
          onSaved={next => {
            setPlans(list => list.some(item => item.id === next.id) ? list.map(item => item.id === next.id ? next : item) : [...list, next]);
            gatewayApi.usage().then(setUsage, () => {});
            setOpenPlan(null);
          }}
          onDefault={async () => { if (editing) { await saveSettings({ defaultPlanId: editing.id }); gatewayApi.usage().then(setUsage, () => {}); } }}
          onDeleted={() => { setPlans(list => list.filter(item => item.id !== editing?.id)); setOpenPlan(null); }} />
      )}
      {creating && (
        <Sheet title={t.newInvite} onClose={() => setCreating(false)}>
          <InviteForm onCreate={async (days, slots, code) => {
            const invite = await gatewayApi.createInvite(days, code, slots);
            setInvites(list => [invite, ...list]);
            await copy(invite.code);
            setCreating(false);
          }} />
        </Sheet>
      )}
    </>
  );
}

export function AdminSheet({ selfId, onClose }: { selfId: string; onClose: () => void }) {
  return (
    <Sheet title={useT().gw.admin} onClose={onClose}>
      <AdminPanel selfId={selfId} />
    </Sheet>
  );
}
