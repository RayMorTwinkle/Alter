import { useEffect, useRef, useState } from "react";
import { desktop, desktopError, type DesktopNodeStatus, type DesktopOptions, type HarnessInfo, type UpdateState } from "../desktop.ts";
import { useT } from "../i18n.tsx";
import { Sheet } from "./Sheets.tsx";

function Harnesses() {
  const t = useT().local;
  const bridge = desktop!.harnesses!;
  const [items, setItems] = useState<HarnessInfo[] | null>(null);
  const [installing, setInstalling] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState("");
  const tail = useRef<HTMLPreElement>(null);
  const load = () => bridge.list().then(setItems, err => setError(desktopError(err)));
  useEffect(() => { void load(); return bridge.onProgress(({ line }) => setLog(lines => [...lines.slice(-200), line])); }, []);
  useEffect(() => { tail.current?.scrollTo(0, tail.current.scrollHeight); }, [log]);

  async function install(id: string) {
    setInstalling(id);
    setLog([]);
    setError("");
    try { await bridge.install(id); await load(); }
    catch (err) { setError(desktopError(err)); }
    finally { setInstalling(null); }
  }

  return (
    <section className="settings-block">
      <h3>{t.harnesses}</h3>
      <p className="settings-hint">{t.harnessesHint}</p>
      {!items && !error && <p className="settings-hint">{t.checking}</p>}
      <ul className="harness-list">
        {items?.map(h => (
          <li key={h.id}>
            <div>
              <b>{h.name}</b>
              <small title={h.path ?? undefined}>
                {h.installed ? [h.version ?? t.unknownVersion, h.managed ? t.managed : t.system].join(" · ") : t.missing}
              </small>
            </div>
            {!h.installed && h.installable && (
              <button className="btn" disabled={!!installing} onClick={() => void install(h.id)}>
                {installing === h.id ? t.installing : t.install}
              </button>
            )}
          </li>
        ))}
      </ul>
      {(installing || log.length > 0) && <pre ref={tail} className="install-log">{log.join("\n") || t.starting}</pre>}
      {error && <p className="form-error">{error}</p>}
    </section>
  );
}

function Updates() {
  const t = useT().local;
  const bridge = desktop!.updates!;
  const [state, setState] = useState<UpdateState | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { void bridge.status().then(setState, err => setError(desktopError(err))); return bridge.onChange(setState); }, []);
  async function run(work: () => Promise<unknown>) {
    setError("");
    try { await work(); } catch (err) { setError(desktopError(err)); }
  }
  if (!state) return null;
  const { status, version } = state;
  const line = status === "checking" ? t.updateChecking
    : status === "available" || status === "downloading" ? t.updateDownloading(version ?? "", state.progress)
    : status === "ready" ? t.updateReady(version ?? "")
    : status === "installing" ? t.updateInstalling
    : status === "error" ? null
    : state.checkedAt ? t.upToDate : null;

  return (
    <section className="settings-block">
      <h3>{t.updates}</h3>
      <div className="update-row">
        <div>
          <b>Alter {state.current}</b>
          {line && <small>{line}</small>}
        </div>
        {status === "ready"
          ? <button className="btn primary" onClick={() => void run(() => bridge.install())}>{t.restartToUpdate}</button>
          : <button className="btn" disabled={["checking", "available", "downloading", "installing"].includes(status)}
              onClick={() => void run(() => bridge.check().then(setState))}>{status === "error" ? t.retry : t.checkUpdates}</button>}
      </div>
      {status === "downloading" && state.progress !== null &&
        <div className="update-progress" role="progressbar" aria-valuenow={Math.round(state.progress * 100)}><i style={{ width: `${state.progress * 100}%` }} /></div>}
      {status === "ready" && state.notes && <p className="settings-hint update-notes">{state.notes}</p>}
      {(error || state.error) && <p className="form-error">{error || state.error}</p>}
    </section>
  );
}

// Desktop-only: manages this computer's node through the Mac app's bridge.
export function LocalNodeSheet({ onClose }: { onClose: () => void }) {
  const t = useT().local;
  const [status, setStatus] = useState<DesktopNodeStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const refresh = () => desktop!.node.status().then(setStatus, err => setError(desktopError(err)));
  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  }, []);

  async function act(work: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try { await work(); await refresh(); }
    catch (err) { setError(desktopError(err)); }
    finally { setBusy(false); }
  }
  const setOption = (key: keyof DesktopOptions, value: boolean) => act(() => desktop!.node.setOptions({ [key]: value }));
  const running = !!status?.pid;
  const rejected = !running && status?.state === "配对被拒绝";
  const state = !status?.paired ? t.unpaired : rejected ? t.rejected : !running ? t.stopped : status.state ?? t.startingNode;

  return (
    <Sheet title={t.title} onClose={onClose}>
      <section className="settings-block">
        <div className="local-status">
          <span className={`dot ${running && status?.state === "在线" ? "on" : ""}`} aria-hidden />
          <b>{status?.name ?? t.thisComputer}</b>
          <span className="settings-hint">{state}</span>
        </div>
        {status && <p className="settings-hint">{t.server} {status.server}</p>}
        {status?.paired && (
          <div className="form-actions">
            {rejected && desktop!.node.repair
              ? <button className="btn primary" disabled={busy} onClick={() => void act(() => desktop!.node.repair!())}>{t.repair}</button>
              : running
              ? <button className="btn" disabled={busy} onClick={() => void act(() => desktop!.node.stop())}>{t.stop}</button>
              : <button className="btn primary" disabled={busy} onClick={() => void act(() => desktop!.node.start())}>{t.start}</button>}
          </div>
        )}
        {error && <p className="form-error">{error}</p>}
      </section>
      {status && (
        <section className="settings-block">
          <h3>{t.background}</h3>
          {(["autostart", "keepAlive"] as const).map(key => (
            <label key={key} className="field toggle-field">
              <input type="checkbox" checked={status.options[key]} disabled={busy} onChange={e => void setOption(key, e.target.checked)} />
              <span>{t[key]}</span>
              <small>{t[`${key}Help`]}</small>
            </label>
          ))}
        </section>
      )}
      {status?.paired && (
        <section className="settings-block">
          <h3>{t.roots}</h3>
          {status.roots.length ? <ul className="root-list">{status.roots.map(r => <li key={r}><code>{r}</code></li>)}</ul>
            : <p className="settings-hint">{t.noRoots}</p>}
        </section>
      )}
      {desktop?.harnesses && <Harnesses />}
      {desktop?.updates && <Updates />}
    </Sheet>
  );
}
