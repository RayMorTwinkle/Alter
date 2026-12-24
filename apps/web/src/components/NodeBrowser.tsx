import { ArrowSquareOut, Browser, ChatCircleDots, CheckCircle, Circle, Prohibit, WarningCircle } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { useT } from "../i18n.tsx";
import type { BrowserDetection, BrowserPatch, Node } from "../types.ts";
import { Empty, ItemIcon, Section, SettingRow } from "./Ui.tsx";

// Which browser Alter drives on this computer: the user's own Chromium browser through Playwright, either attached to
// the running browser via its extension (keeps logins) or launched on a separate Alter profile (no extension), ego lite,
// or none. Both Playwright modes use the installed browser; nothing is downloaded. Switching is a rebind.
export function NodeBrowser({ node, title }: { node: Node; title?: string }) {
  const t = useT().browser;
  const [info, setInfo] = useState<BrowserDetection | null>(null);
  const [choice, setChoice] = useState<string>("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const load = () => api.nodeBrowser(node.id).then(next => {
    setInfo(next);
    setChoice(c => c || next.browser || next.browsers.find(b => b.supported)?.id || "");
  }, err => setError((err as Error).message));
  useEffect(() => { void load(); }, [node.id]);

  async function run(label: string, work: () => Promise<BrowserDetection & { message?: string }>) {
    setBusy(label);
    setError("");
    setNotice("");
    try { const next = await work(); setInfo(next); if (next.message) setNotice(next.message); } catch (err) { setError((err as Error).message); }
    finally { setBusy(null); }
  }
  const use = (label: string, patch: BrowserPatch) => void run(label, () => api.setNodeBrowser(node.id, patch));

  async function guided() {
    setBusy("guided");
    setError("");
    try { await api.send(t.guidedText(node.name)); setNotice(t.guidedSent); } catch (err) { setError((err as Error).message); }
    finally { setBusy(null); }
  }

  if (!info) return (
    <Section title={title ?? t.title} hint={title ? undefined : t.hint}>{error ? <p className="form-error">{error}</p> : <Empty title={t.loading} />}</Section>
  );
  const supported = info.browsers.filter(b => b.supported);
  const mode = info.backend;
  const existing = mode === "existing";
  const profile = mode === "profile";
  const playwright = existing || profile;
  const recommended = info.recommended ?? (supported.length ? "existing" : "ego");
  const extensionOk = info.checks.find(c => c.id === "extension")?.ok;
  const browserName = info.browsers.find(b => b.id === info.browser)?.name ?? info.browser;
  const choiceName = supported.find(b => b.id === choice)?.name ?? choice;
  const using = playwright ? (profile ? `${browserName} · ${t.profileTag}` : browserName) : mode === "ego" ? "ego lite" : t.offNow;
  const checksOk = info.checks.every(c => c.ok);
  const pill = mode === "off" ? "" : playwright ? (checksOk ? " on" : " alert") : info.egoAvailable ? " on" : " alert";
  // A Playwright row offers 使用 when it isn't the current mode, or when another browser is picked above.
  const offer = (row: "existing" | "profile") => mode !== row || choice !== info.browser;

  return (
    <Section title={title ?? t.title} hint={title ? undefined : t.hint} action={<span className={`status-pill${pill}`}>{using}</span>}>
      <ul className="list">
        {supported.length > 0 ? (
          <SettingRow title={t.whichBrowser} hint={t.whichBrowserHint}>
            <select className="compact" value={choice} onChange={e => setChoice(e.target.value)} aria-label={t.pick}>
              {supported.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </SettingRow>
        ) : <li className="list-row"><span className="list-meta">{t.noBrowser}</span></li>}
        {([["existing", t.existing, t.existingHint], ["profile", t.profile, t.profileHint]] as const).map(([row, title, hint]) => (
          <li key={row} className={`list-row browser-choice${mode === row ? " current" : ""}`}>
            <ItemIcon icon={Browser} state={mode === row ? "on" : "off"} />
            <span className="list-main">
              <span className="list-title"><b>{title}</b>{recommended === row && <small className="tag">{t.recommended}</small>}</span>
              <span className="list-meta" role="status">{busy === row && !info.playwrightInstalled ? t.preparingPlaywright : hint}</span>
            </span>
            {supported.length > 0 && offer(row) && (
              <span className="list-trail">
                <button className="btn" disabled={!!busy || !choice} onClick={() => use(row, { backend: row, browser: choice })}>
                  {busy === row ? t.switching : mode === row ? t.useNamed(choiceName) : t.use}
                </button>
              </span>
            )}
          </li>
        ))}
        <li className={`list-row browser-choice${mode === "ego" ? " current" : ""}`}>
          <ItemIcon icon={Browser} state={mode === "ego" ? "on" : "off"} />
          <span className="list-main">
            <span className="list-title"><b>ego lite</b>{recommended === "ego" && <small className="tag">{t.recommended}</small>}</span>
            <span className="list-meta">{info.egoAvailable ? t.egoReady : t.egoMissing}</span>
          </span>
          {mode !== "ego" && (
            <span className="list-trail">
              <button className="btn quiet" disabled={!!busy} onClick={() => use("ego", { backend: "ego" })}>{busy === "ego" ? t.switching : t.use}</button>
            </span>
          )}
        </li>
        <li className={`list-row browser-choice${mode === "off" ? " current" : ""}`}>
          <ItemIcon icon={Prohibit} state={mode === "off" ? "on" : "off"} />
          <span className="list-main">
            <span className="list-title"><b>{t.off}</b></span>
            <span className="list-meta">{t.offHint}</span>
          </span>
          {mode !== "off" && (
            <span className="list-trail">
              <button className="btn quiet" disabled={!!busy} onClick={() => use("off", { backend: "off" })}>{busy === "off" ? t.switching : t.use}</button>
            </span>
          )}
        </li>
      </ul>
      <p className="group-hint">{t.switchHint}</p>

      {playwright && <>
        <ul className="list browser-checks">
          {info.checks.map(check => (
            <li key={check.id} className="list-row">
              {check.ok ? <CheckCircle className="check-ok" weight="fill" /> : check.id === "extension" ? <Circle className="check-wait" /> : <WarningCircle className="check-bad" weight="fill" />}
              <span className="list-main">
                <span className="list-title"><b>{t.checks[check.id] ?? check.label}</b></span>
                {!check.ok && check.detail && check.id !== "extension" && <span className="list-meta">{check.detail}</span>}
              </span>
              {check.id === "playwright" && !check.ok && (
                <span className="list-trail">
                  <button className="btn" disabled={!!busy} onClick={() => void run("install", () => api.installNodeBrowser(node.id))}>
                    {busy === "install" ? t.installing : t.install}
                  </button>
                </span>
              )}
              {check.id === "extension" && !check.ok && (
                <span className="list-trail">
                  {/* Opening it on the node puts the store page in the browser Alter will drive, not in whatever is showing this page. */}
                  <button className="btn" disabled={!!busy} onClick={() => void run("open", () => api.openNodeBrowserExtension(node.id))}>
                    {busy === "open" ? t.opening : t.openIn(browserName ?? "")}
                  </button>
                  <a className="text-btn" href={info.extensionUrl} target="_blank" rel="noreferrer">{t.copyLink} <ArrowSquareOut /></a>
                </span>
              )}
            </li>
          ))}
        </ul>
        {existing && !extensionOk && !notice && <p className="group-hint">{t.extensionSteps(browserName ?? "")}</p>}
        {profile && <p className="group-hint">{t.profileFirst(browserName ?? "")}</p>}
      </>}
      {existing && <>
        <ul className="list">
          <SettingRow title={t.token} hint={info.extensionTokenSet ? t.tokenSet : t.tokenHint}>
            <span className="inline-form">
              <input type="password" className="setting-input" value={token} autoComplete="off" placeholder={info.extensionTokenSet ? "••••••" : ""}
                onChange={e => setToken(e.target.value)} />
              <button className="btn" disabled={!!busy || !token.trim()}
                onClick={() => void run("token", () => api.setNodeBrowser(node.id, { backend: "existing", browser: info.browser!, extensionToken: token.trim() })).then(() => setToken(""))}>
                {t.save}
              </button>
            </span>
          </SettingRow>
        </ul>
      </>}

      <ul className="list">
        <li className="list-row">
          <ItemIcon icon={ChatCircleDots} state="on" />
          <span className="list-main">
            <span className="list-title"><b>{t.guided}</b></span>
            <span className="list-meta">{t.guidedHint}</span>
          </span>
          <span className="list-trail">
            <button className="btn" disabled={!!busy} onClick={() => void guided()}>{t.guidedGo}</button>
          </span>
        </li>
      </ul>
      {notice && <p className="group-hint">{notice}</p>}
      <button className="text-btn more" onClick={() => void load()}>{t.recheck}</button>
      {error && <p className="form-error">{error}</p>}
    </Section>
  );
}
