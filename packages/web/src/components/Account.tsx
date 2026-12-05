import { useEffect, useState } from "react";
import { gatewayApi } from "../api.ts";
import { clock } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { BrainLocation, GatewayUser } from "../types.ts";
import { ModelAccount } from "./ModelAccount.tsx";
import { Sheet } from "./Sheets.tsx";

// One-time code for the Mac app's "use a pairing code" sign-in; redeeming it pairs that computer to this account.
export function PairingCode() {
  const t = useT().gw;
  const [code, setCode] = useState<{ code: string; expiresAt: number } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function issue() {
    setBusy(true);
    setError("");
    try { setCode(await gatewayApi.pairingCode()); }
    catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  return (
    <div className="pairing-code">
      {code && <b className="pairing-code-value">{code.code}</b>}
      {code && <p className="settings-hint">{t.codeExpires(clock(code.expiresAt))}</p>}
      {error && <p className="form-error">{error}</p>}
      <button className={code ? "text-btn" : "btn"} disabled={busy} onClick={() => void issue()}>{t.newCode}</button>
    </div>
  );
}

// Where this account's Brain runs. Switching to local happens in the Mac app; switching back can happen anywhere,
// so a lost or offline local Brain never locks the account out.
function BrainPlace({ user }: { user: GatewayUser }) {
  const t = useT().gw.brain;
  const [brain, setBrain] = useState<BrainLocation>(user.brain ?? { location: "cloud", online: true });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { gatewayApi.me().then(me => me.brain && setBrain(me.brain), () => {}); }, []);
  async function toCloud() {
    if (!confirm(t.toCloudConfirm)) return;
    setBusy(true);
    setError("");
    try { await gatewayApi.brainToCloud(); location.reload(); }
    catch (err) { setError((err as Error).message); setBusy(false); }
  }
  const local = brain.location === "local";
  return (
    <div className="brain-place">
      <div className="model-source">
        <b>{local ? t.local : t.cloud}{local && <span className={`brain-state ${brain.online ? "on" : "off"}`}>{brain.online ? t.online : t.offline}</span>}</b>
        <small>{local ? (brain.online ? t.localHint : t.offlineHint) : t.cloudHint}</small>
      </div>
      {!local && <p className="settings-hint">{user.role === "admin" ? t.adminHint : t.toLocalHint}</p>}
      {error && <p className="form-error">{error}</p>}
      {local && <button className="text-btn" disabled={busy} onClick={() => void toCloud()}>{t.toCloud}</button>}
    </div>
  );
}

export function AccountSheet({ user, onLogout, onClose }: { user: GatewayUser; onLogout: () => void; onClose: () => void }) {
  const t = useT().gw;
  return (
    <Sheet title={t.account} onClose={onClose}>
      <section className="settings-block">
        <div className="account-identity">
          <b>{user.username}</b>
          <span className="settings-hint">{t.role[user.role]}</span>
        </div>
      </section>
      <section className="settings-block">
        <p className="settings-hint">{t.accountHint}</p>
        <PairingCode />
      </section>
      <section className="settings-block">
        <h3>{t.brain.title}</h3>
        <BrainPlace user={user} />
      </section>
      <section className="settings-block">
        <h3>{t.model.title}</h3>
        <ModelAccount />
      </section>
      <section className="settings-block">
        <button className="btn" onClick={onLogout}>{t.logout}</button>
      </section>
    </Sheet>
  );
}
