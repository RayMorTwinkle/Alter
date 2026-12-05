import { useState, type FormEvent } from "react";
import { gatewayApi, Unauthorized } from "../api.ts";
import { desktop, desktopError } from "../desktop.ts";
import { useT } from "../i18n.tsx";
import type { GatewayUser } from "../types.ts";

// Invite links look like /app?invite=CODE, so a roommate lands straight on the sign-up form.
const linkedInvite = new URLSearchParams(location.search).get("invite") ?? "";

export function GatewayLogin({ onDone }: { onDone: (user: GatewayUser, error?: string) => void }) {
  const t = useT().gw;
  const [mode, setMode] = useState<"login" | "register" | "code">(linkedInvite ? "register" : "login");
  const [form, setForm] = useState({ username: "", password: "", invite: linkedInvite, code: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const field = (key: keyof typeof form) => ({ value: form[key], onChange: (event: { target: { value: string } }) => setForm({ ...form, [key]: event.target.value }) });
  const ready = mode === "code" ? form.code.trim() : form.username && form.password && (mode === "login" || form.invite);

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
            <span>{t.invite}</span>
            <input autoComplete="off" spellCheck={false} {...field("invite")} />
          </label>
        )}
        </>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="btn primary" disabled={!ready || busy}>{mode === "code" ? t.pair : mode === "login" ? t.login : t.register}</button>
        <button type="button" className="text-btn" onClick={() => { setMode(mode === "login" ? "register" : "login"); setError(""); }}>
          {mode === "login" ? t.toRegister : t.toLogin}
        </button>
        {desktop && mode !== "code" && (
          <button type="button" className="text-btn" onClick={() => { setMode("code"); setError(""); }}>{t.toCode}</button>
        )}
      </form>
    </main>
  );
}
