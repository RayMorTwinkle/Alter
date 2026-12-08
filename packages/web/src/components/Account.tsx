import { useEffect, useState } from "react";
import { gatewayApi } from "../api.ts";
import { clock } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { BrainLocation, GatewayUser } from "../types.ts";
import { ModelAccount } from "./ModelAccount.tsx";
import { Sheet } from "./Sheets.tsx";
import { Section, SettingRow } from "./Ui.tsx";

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

function BrainPlace({ user }: { user: GatewayUser }) {
  const t = useT().gw.brain;
  const [brain, setBrain] = useState<BrainLocation>(user.brain ?? { location: "cloud", online: true });
  useEffect(() => { gatewayApi.me().then(me => me.brain && setBrain(me.brain), () => {}); }, []);
  const local = brain.location === "local";
  const note = brain.location === "cloud" ? (user.role === "admin" ? t.adminHint : t.toLocalHint) : local ? t.cloudUnavailable : null;
  return <>
    <ul className="list">
      <SettingRow title={t[brain.location]} hint={brain.location === "none" ? t.setupHint : local ? (brain.online ? t.localHint : t.offlineHint) : t.cloudHint}>
        {local && <span className={`status-pill${brain.online ? " on" : ""}`}>{brain.online ? t.online : t.offline}</span>}
      </SettingRow>
    </ul>
    {note && <p className="group-hint">{note}</p>}
  </>;
}

export function AccountSheet({ user, onLogout, onClose }: { user: GatewayUser; onLogout: () => void; onClose: () => void }) {
  const t = useT().gw;
  const a = useT().account;
  return (
    <Sheet title={t.account} onClose={onClose}>
      <Section>
        <ul className="list">
          <SettingRow title={user.username} hint={t.role[user.role]}>
            <button className="btn quiet" onClick={onLogout}>{t.logout}</button>
          </SettingRow>
        </ul>
      </Section>
      <Section title={a.pairTitle} hint={t.accountHint}>
        <ul className="list"><PairingRow /></ul>
      </Section>
      <Section title={t.brain.title}><BrainPlace user={user} /></Section>
      <Section title={t.model.title}><ModelAccount /></Section>
    </Sheet>
  );
}

function PairingRow() {
  const t = useT().gw;
  const a = useT().account;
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
    <SettingRow title={code ? <b className="pairing-code-value">{code.code}</b> : a.pairCode} hint={error || (code ? t.codeExpires(clock(code.expiresAt)) : a.pairHint)}>
      <button className={code ? "btn quiet" : "btn"} disabled={busy} onClick={() => void issue()}>{t.newCode}</button>
    </SettingRow>
  );
}
