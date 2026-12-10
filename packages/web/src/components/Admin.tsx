import { CaretDown, CaretRight, Plus, ShieldCheck, Ticket, User, X } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { gatewayApi, peek } from "../api.ts";
import { clock, compactNumber } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { GatewayAdminUser, GatewayInvite, GatewayMode, GatewayUsage } from "../types.ts";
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
          {usage && <Meter used={usage.inputTokens + usage.outputTokens} quota={usage.mode === "own" ? null : usage.quota} />}
          <CaretRight className="row-caret" />
        </span>
      </button>
    </li>
  );
}

// Everything an admin can do to one account, in one drawer.
function UserSheet({ user, usage, self, onChange, onClose }: {
  user: GatewayAdminUser; usage?: UserUsage; self: boolean; onChange: (next: GatewayAdminUser) => void; onClose: () => void;
}) {
  const t = useT().gw;
  const a = useT().admin;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [quota, setQuota] = useState(usage?.quota == null ? "" : compactNumber(usage.quota));
  const [password, setPassword] = useState("");
  async function run(work: () => Promise<GatewayAdminUser | void>, done?: string) {
    setBusy(true);
    setError("");
    setNote("");
    try { const next = await work(); if (next) onChange(next); if (done) setNote(done); }
    catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  function saveQuota() {
    const tokenQuota = parseQuota(quota);
    if (tokenQuota === undefined) { setError(t.quotaInvalid); return; }
    void run(() => gatewayApi.updateUser(user.id, { tokenQuota }), a.saved);
  }
  const failing = failingOf(user);
  const used = usage ? usage.inputTokens + usage.outputTokens : 0;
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
            <SettingRow title={t.model.used(compactNumber(used))} hint={[t.model.requests(usage.requests), usage.mode !== "own" && (usage.quota === null ? t.model.unlimited : t.model.of(compactNumber(usage.quota)))].filter(Boolean).join(" · ")}>
              <Meter used={used} quota={usage.mode === "own" ? null : usage.quota} />
            </SettingRow>
            {user.role !== "admin" && usage.mode !== "own" && (
              <SettingRow title={t.setQuota} hint={a.quotaHint}>
                <span className="inline-form">
                  <input type="text" className="setting-input" value={quota} placeholder={a.unlimited} onChange={e => setQuota(e.target.value)} onKeyDown={e => { if (e.key === "Enter") saveQuota(); }} />
                  <button className="btn" disabled={busy} onClick={saveQuota}>{a.save}</button>
                </span>
              </SettingRow>
            )}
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
  const load = () => {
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
      {mode === "multi" && <Section title={t.invites} count={live.length || undefined} hint={a.invitesLead}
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
        <UserSheet key={selected.id} user={selected} usage={usageOf(selected.id)} self={selected.id === selfId} onClose={() => setOpenUser(null)}
          onChange={next => {
            setUsers(list => list?.map(item => item.id === next.id ? next : item) ?? null);
            gatewayApi.usage().then(setUsage, () => {});
          }} />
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
