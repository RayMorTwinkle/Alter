import { useEffect, useState, type FormEvent } from "react";
import { gatewayApi, Unauthorized } from "../api.ts";
import { desktop, desktopError, type DesktopHub } from "../desktop.ts";
import { useT } from "../i18n.tsx";
import type { GatewayMode, GatewayUser } from "../types.ts";

const officialHub = "https://alter.raymor.top";

// Which server the desktop app talks to. Changing it reloads the window from the new origin.
function HubChoice() {
  const t = useT().gw;
  const [hub, setHub] = useState<DesktopHub | null>(null);
  const [editing, setEditing] = useState(false);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { void desktop?.hub?.().then(setHub, () => {}); }, []);
  if (!hub || !desktop?.setHub) return null;
  async function connect(next: string) {
    setBusy(true);
    setError("");
    try { setHub(await desktop!.setHub!(next)); setEditing(false); }
    catch (err) { setError(desktopError(err)); }
    finally { setBusy(false); }
  }
  const host = new URL(hub.server).host;
  return (
    <div className="hub-choice">
      {editing ? (
        <form onSubmit={event => { event.preventDefault(); if (url.trim()) void connect(url.trim()); }}>
          <label>
            <span>{t.hub}</span>
            <input autoFocus inputMode="url" autoCapitalize="off" spellCheck={false} placeholder={t.hubPlaceholder} value={url} onChange={e => setUrl(e.target.value)} />
            <small>{t.hubWarning}</small>
          </label>
          {error && <p className="form-error" role="alert">{error}</p>}
          <div className="form-actions">
            <button className="btn primary" disabled={!url.trim() || busy}>{t.hubSave}</button>
            <button type="button" className="text-btn" onClick={() => { setEditing(false); setError(""); }}>{t.hubCancel}</button>
            {!hub.official && <button type="button" className="text-btn" disabled={busy} onClick={() => void connect(officialHub)}>{t.hubBackOfficial}</button>}
          </div>
        </form>
      ) : (
        <p className="hub-line">
          {t.hub}：<b>{host}</b>{hub.official && <small>{t.hubOfficial}</small>}
          <button type="button" className="text-btn" onClick={() => { setUrl(hub.official ? "" : hub.server); setEditing(true); }}>{t.hubChange}</button>
        </p>
      )}
      {!editing && !hub.official && <small className="hub-warning">{t.hubWarning}</small>}
    </div>
  );
}

// A fresh server has no administrator yet; the one-time code from its startup log proves the visitor runs it.
export function GatewaySetup({ onDone }: { onDone: (user: GatewayUser) => void }) {
  const t = useT().gw;
  const [form, setForm] = useState({ code: "", username: "", password: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const field = (key: keyof typeof form) => ({ value: form[key], onChange: (event: { target: { value: string } }) => setForm({ ...form, [key]: event.target.value }) });
  const ready = form.code.trim() && form.username && form.password;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    try {
      const user = await gatewayApi.setup(form.code.trim(), form.username.trim(), form.password);
      if (location.pathname === "/setup") history.replaceState(null, "", "/app");
      onDone(user);
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  return (
    <main className="login">
      <form onSubmit={submit} className="login-card">
        <div className="wordmark large">Alter</div>
        <h1>{t.setupTitle}</h1>
        <p className="login-lead">{t.setupLead}</p>
        <label>
          <span>{t.setupCode}</span>
          <input autoFocus autoComplete="off" autoCapitalize="characters" spellCheck={false} placeholder="ABCD-EFGH" className="code-input" {...field("code")} />
          <small>{t.setupCodeHint}</small>
        </label>
        <label>
          <span>{t.username}</span>
          <input autoComplete="username" autoCapitalize="off" spellCheck={false} {...field("username")} />
          <small>{t.usernameHint}</small>
        </label>
        <label>
          <span>{t.password}</span>
          <input type="password" autoComplete="new-password" {...field("password")} />
          <small>{t.passwordHint}</small>
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="btn primary" disabled={!ready || busy}>{t.setupSubmit}</button>
      </form>
    </main>
  );
}

// Invite links look like /app?invite=CODE, so a roommate lands straight on the sign-up form.
const linkedInvite = new URLSearchParams(location.search).get("invite") ?? "";

export function GatewayLogin({ mode: knownMode, onDone }: { mode?: GatewayMode; onDone: (user: GatewayUser, error?: string) => void }) {
  const t = useT().gw;
  const [serverMode, setServerMode] = useState(knownMode);
  // With open registration the invite field is optional; it stays for links that carry one.
  const [openRegistration, setOpenRegistration] = useState(false);
  // A single-user server has nobody to invite, so sign-up stays out of sight until the mode says otherwise.
  const canRegister = serverMode === "multi";
  const [mode, setMode] = useState<"login" | "register" | "code">(linkedInvite && knownMode !== "single" ? "register" : "login");
  const [form, setForm] = useState({ username: "", password: "", invite: linkedInvite, code: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const field = (key: keyof typeof form) => ({ value: form[key], onChange: (event: { target: { value: string } }) => setForm({ ...form, [key]: event.target.value }) });
  useEffect(() => {
    void gatewayApi.info().then(info => {
      setOpenRegistration(info.openRegistration);
      if (knownMode) return;
      setServerMode(info.mode);
      if (info.mode === "single") setMode(current => current === "register" ? "login" : current);
    }, () => { if (!knownMode) setServerMode("multi"); });
  }, [knownMode]);
  const ready = mode === "code" ? form.code.trim() : form.username && form.password && (mode === "login" || openRegistration || form.invite);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    try {
      if (mode === "code") {
        try {
          if (await desktop!.pairWithCode(form.code)) { location.replace("/app"); return; }
        } catch (err) {
          const me = await gatewayApi.me().catch(() => undefined);
          if (me?.brain?.online === false) { onDone(me, desktopError(err)); return; }
          throw new Error(desktopError(err));
        }
        onDone(await gatewayApi.me());
        return;
      }
      if (mode === "register") await gatewayApi.register(form.username.trim(), form.password, form.invite.trim());
      const user = await gatewayApi.login(form.username.trim(), form.password);
      if (linkedInvite) history.replaceState(null, "", location.pathname);
      if (!desktop?.brain && user.brain?.online === false) { location.replace("/app"); return; }
      onDone(user);
    } catch (err) {
      setError(err instanceof Unauthorized ? t.failed : (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <form onSubmit={submit} className="login-card">
        <div className="wordmark large">Alter</div>
        <h1>{mode === "code" ? t.codeTitle : mode === "login" ? t.loginTitle : t.registerTitle}</h1>
        {mode === "code" ? (
          <label>
            <span>{t.code}</span>
            <input autoFocus autoComplete="off" autoCapitalize="characters" spellCheck={false} placeholder="ABCD-EFGH" className="code-input" {...field("code")} />
            <small>{t.codeHint}</small>
          </label>
        ) : <>
        <label>
          <span>{t.username}</span>
          <input autoFocus autoComplete="username" autoCapitalize="off" spellCheck={false} {...field("username")} />
          {mode === "register" && <small>{t.usernameHint}</small>}
        </label>
        <label>
          <span>{t.password}</span>
          <input type="password" autoComplete={mode === "login" ? "current-password" : "new-password"} {...field("password")} />
          {mode === "register" && <small>{t.passwordHint}</small>}
        </label>
        {mode === "register" && (
          <label>
            <span>{openRegistration ? t.inviteOptional : t.invite}</span>
            <input autoComplete="off" spellCheck={false} {...field("invite")} />
          </label>
        )}
        </>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="btn primary" disabled={!ready || busy}>{mode === "code" ? t.pair : mode === "login" ? t.login : t.register}</button>
        {(canRegister || mode !== "login") && (
          <button type="button" className="text-btn" onClick={() => { setMode(mode === "login" && canRegister ? "register" : "login"); setError(""); }}>
            {mode === "login" ? t.toRegister : t.toLogin}
          </button>
        )}
        {desktop && mode !== "code" && (
          <button type="button" className="text-btn" onClick={() => { setMode("code"); setError(""); }}>{t.toCode}</button>
        )}
        {mode !== "code" && <HubChoice />}
      </form>
    </main>
  );
}
