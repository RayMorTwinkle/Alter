import { useState } from "react";
import { gatewayApi } from "../api.ts";
import { clock } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { GatewayUser } from "../types.ts";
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
        <h3>{t.model.title}</h3>
        <ModelAccount />
      </section>
      <section className="settings-block">
        <button className="btn" onClick={onLogout}>{t.logout}</button>
      </section>
    </Sheet>
  );
}
