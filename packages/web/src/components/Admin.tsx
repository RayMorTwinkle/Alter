import { useEffect, useState } from "react";
import { gatewayApi, peek } from "../api.ts";
import { clock, compactNumber } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { GatewayAdminUser, GatewayInvite, GatewayUsage } from "../types.ts";
import { Sheet } from "./Sheets.tsx";
import { Lead } from "./Ui.tsx";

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

function UserCard({ user, usage, self, onChange }: {
  user: GatewayAdminUser; usage?: UserUsage; self: boolean; onChange: (next: GatewayAdminUser) => void;
}) {
  const t = useT().gw;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(work: () => Promise<GatewayAdminUser | void>) {
    setBusy(true);
    setError("");
    try { const next = await work(); if (next) onChange(next); }
    catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  const resetPassword = () => {
    const password = prompt(t.newPassword);
    if (password) void run(() => gatewayApi.updateUser(user.id, { password }));
  };
  const setQuota = () => {
    const input = prompt(t.quotaPrompt, usage?.quota == null ? "" : String(usage.quota));
    if (input === null) return;
    const tokenQuota = parseQuota(input);
    if (tokenQuota === undefined) { setError(t.quotaInvalid); return; }
    void run(() => gatewayApi.updateUser(user.id, { tokenQuota }));
  };
  const failing = user.instance.status === "backoff" || user.instance.status === "unavailable";
  return (
    <li>
      <div className="list-row">
        <i className={`list-dot${failing ? " alert" : user.disabled ? " off" : ""}`} aria-hidden />
        <div className="list-main">
          <span className="list-title">
            <b>{user.username}</b>
            {user.role === "admin" && <small>{t.role.admin}</small>}
            {user.disabled && <small>{t.disabled}</small>}
            {usage?.mode === "own" && <small>{t.ownKey}</small>}
          </span>
          <span className={`list-meta${failing ? " alert" : ""}`}>
            {[user.brain && `Brain · ${t.brain[user.brain]}`, `${t.instance[user.instance.status]} · ${megabytes(user.instance.rss)}`,
              usage && t.usageLine(compactNumber(usage.inputTokens + usage.outputTokens), usage.mode === "own" || usage.quota === null ? null : compactNumber(usage.quota)),
              `${t.lastLogin} ${user.lastLoginAt ? clock(user.lastLoginAt) : t.never}`].filter(Boolean).join(" · ")}
          </span>
          {error && <span className="list-meta alert">{error}</span>}
        </div>
        <span className="list-trail">
          {user.instance.managed && <button className="text-btn" disabled={busy} onClick={() => void run(() => gatewayApi.restartUser(user.id))}>{t.restart}</button>}
          <button className="text-btn" disabled={busy} onClick={resetPassword}>{t.resetPassword}</button>
          {user.role !== "admin" && <button className="text-btn" disabled={busy} onClick={setQuota}>{t.setQuota}</button>}
          {/* The founding admin is bound to the production instance and cannot be disabled. */}
          {!self && (user.role === "user" || user.instance.managed) && (
            <button className="text-btn" disabled={busy} onClick={() => void run(() => gatewayApi.updateUser(user.id, { disabled: !user.disabled }))}>
              {user.disabled ? t.enable : t.disable}
            </button>
          )}
        </span>
      </div>
    </li>
  );
}

function inviteState(invite: GatewayInvite, t: ReturnType<typeof useT>["gw"], users: GatewayAdminUser[]) {
  if (invite.maxUses === 1 && invite.usedBy) return t.used(users.find(user => user.id === invite.usedBy)?.username ?? invite.usedBy);
  const usage = invite.maxUses > 1 ? t.usage(invite.uses, invite.maxUses) + " · " : "";
  if (invite.revoked) return usage + t.revoked;
  if (invite.expiresAt < Date.now()) return usage + t.expired;
  return usage + (invite.uses < invite.maxUses ? `${t.expires} ${clock(invite.expiresAt)}` : "");
}

export function AdminPanel({ selfId }: { selfId: string }) {
  const t = useT().gw;
  const [users, setUsers] = useState<GatewayAdminUser[] | null>(() => peek<GatewayAdminUser[]>("/gateway/admin/users") ?? null);
  const [invites, setInvites] = useState<GatewayInvite[]>(() => peek<GatewayInvite[]>("/gateway/admin/invites") ?? []);
  const [days, setDays] = useState(7);
  const [slots, setSlots] = useState(1);
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState("");
  const [error, setError] = useState("");
  const [usage, setUsage] = useState<GatewayUsage | null>(() => peek<GatewayUsage>("/gateway/admin/usage") ?? null);
  const load = () => {
    gatewayApi.users().then(setUsers, err => setError((err as Error).message));
    gatewayApi.usage().then(setUsage, () => {});
    gatewayApi.invites().then(setInvites, () => {});
  };
  useEffect(load, []);
  // Instance memory and status move on their own; refresh while the sheet is open.
  useEffect(() => {
    const timer = setInterval(() => {
      gatewayApi.users().then(setUsers, () => {});
      gatewayApi.usage().then(setUsage, () => {});
    }, 10_000);
    return () => clearInterval(timer);
  }, []);

  async function create() {
    try {
      const invite = await gatewayApi.createInvite(days, code.trim() || undefined, slots);
      setInvites(list => [invite, ...list]); setCode(""); await copy(invite.code);
    }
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
  const open = (invite: GatewayInvite) => invite.uses < invite.maxUses && !invite.revoked && invite.expiresAt > Date.now();
  const sorted = [...invites].sort((a, b) => Number(open(b)) - Number(open(a)) || b.createdAt - a.createdAt);

  const live = sorted.filter(open);
  const done = sorted.filter(invite => !open(invite));
  const inviteRow = (invite: GatewayInvite) => (
    <li key={invite.code}>
      <div className="list-row">
        <div className="list-main">
          <span className="list-title"><code>{invite.code}</code></span>
          <span className="list-meta">{inviteState(invite, t, users ?? [])}</span>
        </div>
        {open(invite) && (
          <span className="list-trail">
            <button className="text-btn" onClick={() => void copy(invite.code)}>{copied === invite.code ? t.copied : t.copyLink}</button>
            <button className="text-btn" onClick={() => void revoke(invite.code)}>{t.revoke}</button>
          </span>
        )}
      </div>
    </li>
  );

  return (
    <>
      {error && <p className="form-error">{error}</p>}
      <section className="page-group">
        <h2>{t.users}{users && <small>{users.length}</small>}</h2>
        {!users && !error && <p className="empty">…</p>}
        {users && (
          <ul className="list">
            {users.map(user => (
              <UserCard key={user.id} user={user} usage={usage?.users.find(u => u.id === user.id)} self={user.id === selfId}
                onChange={next => {
                  setUsers(list => list?.map(item => item.id === next.id ? next : item) ?? null);
                  gatewayApi.usage().then(setUsage, () => {});
                }} />
            ))}
          </ul>
        )}
      </section>
      <section className="page-group">
        <h2>{t.invites}<small>{live.length}</small></h2>
        <Lead className="settings-hint" text={t.invitesHint} />
        <div className="list">
          <form className="list-form" onSubmit={event => { event.preventDefault(); void create(); }}>
            <label>{t.days}{" "}
              <select value={days} onChange={event => setDays(Number(event.target.value))}>
                {[1, 7, 30, 365].map(n => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            <label>{t.slots}{" "}
              <select value={slots} onChange={event => setSlots(Number(event.target.value))}>
                {[1, 3, 5, 10].map(n => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            <input value={code} placeholder={t.customCode} aria-label={t.invite} onChange={event => setCode(event.target.value)} />
            <button type="submit" className="btn primary">{t.newInvite}</button>
          </form>
          {live.length === 0 && <p className="list-meta list-empty">{t.noInvites}</p>}
          {live.length > 0 && <ul className="list-plain">{live.map(inviteRow)}</ul>}
          {done.length > 0 && (
            <details className="list-fold">
              <summary>{t.closedInvites(done.length)}</summary>
              <ul>{done.map(inviteRow)}</ul>
            </details>
          )}
        </div>
      </section>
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
