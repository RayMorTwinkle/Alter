import { ArrowSquareOut, Browser, CheckCircle, Circle, WarningCircle } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { useT } from "../i18n.tsx";
import type { BrowserDetection, Node } from "../types.ts";
import { Empty, ItemIcon, Section, SettingRow } from "./Ui.tsx";

// Which browser Alter drives on this computer: the user's own Chromium browser through Playwright (preferred), or ego lite.
export function NodeBrowser({ node }: { node: Node }) {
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

  if (!info) return (
    <Section title={t.title} hint={t.hint}>{error ? <p className="form-error">{error}</p> : <Empty title={t.loading} />}</Section>
  );
  const supported = info.browsers.filter(b => b.supported);
  const existing = info.backend === "existing";
  const recommended = info.recommended ?? (supported.length ? "existing" : "ego");
  const extensionOk = info.checks.find(c => c.id === "extension")?.ok;
  const using = existing ? info.browsers.find(b => b.id === info.browser)?.name ?? info.browser : "ego lite";

  return (
    <Section title={t.title} hint={t.hint} action={<span className={`status-pill${existing ? (extensionOk ? " on" : " alert") : info.egoAvailable ? " on" : " alert"}`}>{using}</span>}>
      <ul className="list">
        <li className={`list-row browser-choice${existing ? " current" : ""}`}>
          <ItemIcon icon={Browser} state={existing ? "on" : "off"} />
          <span className="list-main">
            <span className="list-title"><b>{t.existing}</b>{recommended === "existing" && <small className="tag">{t.recommended}</small>}</span>
            <span className="list-meta">{supported.length ? t.existingHint : t.noBrowser}</span>
          </span>
          {supported.length > 0 && (
            <span className="list-trail">
              <select className="compact" value={choice} onChange={e => setChoice(e.target.value)} aria-label={t.pick}>
                {supported.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
              {(!existing || choice !== info.browser) && (
                <button className="btn" disabled={!!busy || !choice}
                  onClick={() => void run("use", () => api.setNodeBrowser(node.id, { backend: "existing", browser: choice }))}>
                  {busy === "use" ? t.switching : t.use}
                </button>
              )}
            </span>
          )}
        </li>
        <li className={`list-row browser-choice${!existing ? " current" : ""}`}>
          <ItemIcon icon={Browser} state={!existing ? "on" : "off"} />
          <span className="list-main">
            <span className="list-title"><b>ego lite</b>{recommended === "ego" && <small className="tag">{t.recommended}</small>}</span>
            <span className="list-meta">{info.egoAvailable ? t.egoReady : t.egoMissing}</span>
          </span>
          {existing && (
            <span className="list-trail">
              <button className="btn quiet" disabled={!!busy} onClick={() => void run("ego", () => api.setNodeBrowser(node.id, { backend: "ego" }))}>
                {busy === "ego" ? t.switching : t.use}
              </button>
            </span>
          )}
        </li>
      </ul>

      {existing && <>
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
                    {busy === "open" ? t.opening : t.openIn(using ?? "")}
                  </button>
                  <a className="text-btn" href={info.extensionUrl} target="_blank" rel="noreferrer">{t.copyLink} <ArrowSquareOut /></a>
                </span>
              )}
            </li>
          ))}
        </ul>
        {!extensionOk && <p className="group-hint">{notice || t.extensionSteps(using ?? "")}</p>}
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
        <button className="text-btn more" onClick={() => void load()}>{t.recheck}</button>
      </>}
      {error && <p className="form-error">{error}</p>}
    </Section>
  );
}
