import { CaretLeft, Check, FolderSimple, Plus, X } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { gatewayApi } from "../api.ts";
import { desktop, desktopError, type DesktopBrainStatus, type DesktopNodeStatus, type DesktopOptions, type HarnessInfo, type UpdateState } from "../desktop.ts";
import { useT } from "../i18n.tsx";

// Everything here runs only inside the desktop app, where `desktop` is defined.
const bridge = () => desktop!;
const homePath = (path: string) => path.replace(/^\/Users\/[^/]+(?=\/|$)/, "~");

function useNodeStatus() {
  const [status, setStatus] = useState<DesktopNodeStatus | null>(null);
  const [error, setError] = useState("");
  const refresh = () => bridge().node.status().then(setStatus, err => setError(desktopError(err)));
  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  }, []);
  return { status, setStatus, error, setError, refresh };
}

function nodeState(status: DesktopNodeStatus | null) {
  const running = !!status?.pid;
  if (!status?.paired) return "unpaired" as const;
  if (!running) return status.state === "配对被拒绝" ? "rejected" as const : "stopped" as const;
  return status.state === "在线" ? "online" as const : "connecting" as const;
}

function Agents({ compact }: { compact?: boolean }) {
  const t = useT().local;
  const harnesses = bridge().harnesses;
  const [items, setItems] = useState<HarnessInfo[] | null>(null);
  const [installing, setInstalling] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState("");
  const tail = useRef<HTMLPreElement>(null);
  const load = () => harnesses!.list().then(setItems, err => setError(desktopError(err)));
  useEffect(() => {
    if (!harnesses) return;
    void load();
    return harnesses.onProgress(({ line }) => setLog(lines => [...lines.slice(-200), line]));
  }, []);
  useEffect(() => { tail.current?.scrollTo(0, tail.current.scrollHeight); }, [log]);
  if (!harnesses) return null;

  async function install(id: string) {
    setInstalling(id);
    setLog([]);
    setError("");
    try { await harnesses!.install(id); await load(); }
    catch (err) { setError(desktopError(err)); }
    finally { setInstalling(null); }
  }

  return (
    <>
      {!items && !error && <p className="local-hint">{t.checking}</p>}
      <ul className={`agent-grid${compact ? " compact" : ""}`}>
        {/* Built-in pi is always listed; other agents only when the local computer already has them. */}
        {items?.filter(h => h.installed || h.installable).map(h => (
          <li key={h.id} className={h.installed ? "ready" : ""}>
            <b>{h.name}</b>
            <small title={h.path ?? undefined}>
              {h.installed ? [h.version ?? t.unknownVersion, h.managed ? t.managed : t.system].join(" · ") : t.missing}
            </small>
            {h.installed
              ? <span className="agent-ready"><Check weight="bold" />{t.agentReady}</span>
              : h.installable
              ? <button className="btn" disabled={!!installing} onClick={() => void install(h.id)}>
                  {installing === h.id ? t.installing : t.install}
                </button>
              : <span className="agent-manual">{t.manual}</span>}
          </li>
        ))}
      </ul>
      {(installing || log.length > 0) && <pre ref={tail} className="install-log">{log.join("\n") || t.starting}</pre>}
      {error && <p className="form-error">{error}</p>}
    </>
  );
}

function Folders({ roots, onChange }: { roots: string[]; onChange: (roots: string[]) => void }) {
  const t = useT().local;
  const node = bridge().node;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(next: string[]) {
    setBusy(true);
    setError("");
    try { onChange(await node.setRoots!(next)); }
    catch (err) { setError(desktopError(err)); }
    finally { setBusy(false); }
  }
  async function add() {
    const picked = await node.chooseFolders!().catch(err => { setError(desktopError(err)); return []; });
    if (picked.length) await save([...roots, ...picked]);
  }
  return (
    <>
      <ul className="folder-list">
        {roots.map(root => (
          <li key={root}>
            <FolderSimple weight="fill" />
            <code title={root}>{homePath(root) === "~" ? t.homeFolder : homePath(root)}</code>
            {node.setRoots && (
              <button className="icon-btn ghost" disabled={busy || roots.length === 1} aria-label={t.removeFolder}
                title={roots.length === 1 ? t.lastFolder : t.removeFolder} onClick={() => void save(roots.filter(r => r !== root))}>
                <X />
              </button>
            )}
          </li>
        ))}
      </ul>
      {node.chooseFolders && node.setRoots && (
        <button className="btn add-folder" disabled={busy} onClick={() => void add()}><Plus />{t.addFolder}</button>
      )}
      {error && <p className="form-error">{error}</p>}
    </>
  );
}

function Updates() {
  const t = useT().local;
  const updates = bridge().updates;
  const [state, setState] = useState<UpdateState | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!updates) return;
    void updates.status().then(setState, err => setError(desktopError(err)));
    return updates.onChange(setState);
  }, []);
  if (!updates || !state) return null;
  async function run(work: () => Promise<unknown>) {
    setError("");
    try { await work(); } catch (err) { setError(desktopError(err)); }
  }
  const { status, version } = state;
  const line = status === "checking" ? t.updateChecking
    : status === "available" || status === "downloading" ? t.updateDownloading(version ?? "", state.progress)
    : status === "ready" ? t.updateReady(version ?? "")
    : status === "installing" ? t.updateInstalling
    : status === "error" ? null
    : state.checkedAt ? t.upToDate : null;

  return (
    <footer className="local-foot">
      <div className="update-row">
        <div>
          <b>Alter {state.current}</b>
          {line && <small>{line}</small>}
        </div>
        {status === "ready"
          ? <button className="btn primary" onClick={() => void run(() => updates.install())}>{t.restartToUpdate}</button>
          : <button className="text-btn" disabled={["checking", "available", "downloading", "installing"].includes(status)}
              onClick={() => void run(() => updates.check().then(setState))}>{status === "error" ? t.retry : t.checkUpdates}</button>}
      </div>
      {status === "downloading" && state.progress !== null &&
        <div className="update-progress" role="progressbar" aria-valuenow={Math.round(state.progress * 100)}><i style={{ width: `${state.progress * 100}%` }} /></div>}
      {status === "ready" && state.notes && <p className="local-hint update-notes">{state.notes}</p>}
      {(error || state.error) && <p className="form-error">{error || state.error}</p>}
    </footer>
  );
}

type BrainSetup = { busy: boolean; error: string; retry: () => Promise<void> };

function LocalBrain({ setup }: { setup?: BrainSetup }) {
  const { brain: t, retry, startingNode } = useT().local;
  const brain = bridge().brain!;
  const [status, setStatus] = useState<DesktopBrainStatus | null>(null);
  const [canMove, setCanMove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const refresh = () => brain.status().then(setStatus, err => setError(desktopError(err)));
  useEffect(() => {
    gatewayApi.me().then(me => setCanMove(me.role !== "admin" && me.brain?.location !== "local"), () => {});
    void refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, []);
  if (!setup && !status?.enabled && !canMove) return null;

  async function move() {
    if (!confirm(t.enableConfirm)) return;
    setBusy(true);
    setError("");
    try {
      await brain.enable((await gatewayApi.pairingCode("brain")).code);
      location.reload();
    } catch (err) { setError(desktopError(err)); setBusy(false); void refresh(); }
  }
  return (
    <section className="local-section">
      <h2>{t.title}</h2>
      {(canMove || status?.enabled) && <p className="local-hint">{t.lead}</p>}
      {status?.enabled ? (
        <div className="brain-status">
          <span className={`brain-state ${status.running ? "on" : "off"}`}>{status.running ? t.running : t.stopped}</span>
          <span className={`brain-state ${status.relay === "connected" ? "on" : status.relay === "connecting" ? "" : "off"}`}>{t.relay[status.relay]}</span>
          {status.version && <small>{t.version(status.version)}</small>}
        </div>
      ) : canMove && <p className="local-hint">{t.caveat}</p>}
      {(setup?.busy || busy) && <p className="settings-hint" role="status">{canMove || busy ? t.enabling : startingNode}</p>}
      {(setup?.error || error) && <p className="form-error" role="alert">{setup?.error || error}</p>}
      <div>
        {setup
          ? <button className="btn" disabled={setup.busy} onClick={() => void setup.retry()}>{retry}</button>
          : status?.enabled ? <p className="local-hint">{t.cloudUnavailable}</p>
          : <button className="btn" disabled={busy} onClick={() => void move()}>{t.enable}</button>}
      </div>
    </section>
  );
}

function Switch({ checked, disabled, onChange, label, help }: {
  checked: boolean; disabled?: boolean; onChange: (value: boolean) => void; label: string; help: string;
}) {
  return (
    <label className="switch-row">
      <span><b>{label}</b><small>{help}</small></span>
      <input type="checkbox" role="switch" className="switch" checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} />
    </label>
  );
}

// The desktop app's local computer page: what Alter can do on this computer, then the controls behind it.
export function LocalPage({ onBack, children, brainSetup, onLogout }: {
  onBack?: () => void; children?: ReactNode; brainSetup?: BrainSetup; onLogout?: () => void;
}) {
  const all = useT();
  const t = all.local;
  const { status, setStatus, error, setError, refresh } = useNodeStatus();
  const [busy, setBusy] = useState(false);
  const node = bridge().node;

  async function act(work: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try { await work(); await refresh(); }
    catch (err) { setError(desktopError(err)); }
    finally { setBusy(false); }
  }
  const setOption = (key: keyof DesktopOptions, value: boolean) => act(() => node.setOptions({ [key]: value }));
  const state = nodeState(status);
  const line = {
    online: status ? t.connectedTo(new URL(status.server).host) : "",
    connecting: t.startingNode, stopped: t.stopped, rejected: t.rejected, unpaired: t.unpaired,
  }[state];

  return (
    <section className="page local-page">
      {onBack && <button className="text-btn back" onClick={onBack}><CaretLeft />{all.shell.back}</button>}
      <header className={`local-hero state-${state}`}>
        <span className="hero-dot" aria-hidden />
        <div className="hero-text">
          <h1>{status?.name ?? t.thisComputer}</h1>
          <p>{state === "online" && <b>{t.online}</b>}{line}</p>
        </div>
        {status?.paired && (
          state === "rejected" && node.repair
            ? <button className="btn primary" disabled={busy} onClick={() => void act(() => node.repair!())}>{t.repair}</button>
            : status.pid
            ? <button className="btn" disabled={busy} onClick={() => void act(() => node.stop())}>{t.stop}</button>
            : <button className="btn primary" disabled={busy} onClick={() => void act(() => node.start())}>{t.start}</button>
        )}
      </header>
      {error && <p className="form-error">{error}</p>}
      <p className="local-lead">{t.lead}</p>

      {brainSetup && <LocalBrain setup={brainSetup} />}

      <section className="local-section">
        <h2>{t.harnesses}</h2>
        <p className="local-hint">{t.harnessesHint}</p>
        <Agents />
      </section>

      {status?.paired && (
        <section className="local-section">
          <h2>{t.roots}</h2>
          <p className="local-hint">{t.foldersHint}</p>
          <Folders roots={status.roots} onChange={roots => setStatus({ ...status, roots })} />
        </section>
      )}

      {!brainSetup && bridge().brain && <LocalBrain />}

      {status && !status.foreground && (
        <section className="local-section">
          <h2>{t.background}</h2>
          <div className="switch-group">
            <Switch label={t.autostart} help={t.autostartHelp} checked={status.options.autostart} disabled={busy}
              onChange={value => void setOption("autostart", value)} />
            <Switch label={t.keepAlive} help={t.keepAliveHelp} checked={status.options.keepAlive} disabled={busy}
              onChange={value => void setOption("keepAlive", value)} />
          </div>
        </section>
      )}

      {children}
      <Updates />
      {onLogout && <div><button className="btn" disabled={brainSetup?.busy} onClick={onLogout}>{all.gw.logout}</button></div>}
    </section>
  );
}

// First run in the desktop app, right after this computer pairs: pick folders, check agents, done.
export function Onboarding() {
  const t = useT().local;
  const o = t.onboarding;
  const { status, setStatus } = useNodeStatus();
  const [step, setStep] = useState(0);
  const [closing, setClosing] = useState(false);
  if (!status?.paired || status.options.onboarded || closing || !bridge().node.setRoots) return null;

  const finish = () => {
    setClosing(true);
    void bridge().node.setOptions({ onboarded: true }).catch(() => setClosing(false));
  };
  const steps = [
    { title: o.welcomeTitle, body: o.welcomeBody, content: null },
    { title: o.foldersTitle, body: o.foldersBody, content: <Folders roots={status.roots} onChange={roots => setStatus({ ...status, roots })} /> },
    { title: o.agentsTitle, body: o.agentsBody, content: <Agents compact /> },
  ];
  const current = steps[step]!;
  const last = step === steps.length - 1;

  return (
    <div className="onboarding" role="dialog" aria-modal="true" aria-labelledby="onboarding-title">
      <div className="onboarding-card">
        <div className="onboarding-progress" aria-label={o.step(step + 1, steps.length)}>
          {steps.map((_, i) => <i key={i} className={i <= step ? "on" : ""} />)}
        </div>
        <h1 id="onboarding-title">{current.title}</h1>
        <p className="onboarding-body">{current.body}</p>
        {current.content && <div className="onboarding-content">{current.content}</div>}
        <div className="onboarding-actions">
          {step === 0
            ? <button className="text-btn" onClick={finish}>{o.skip}</button>
            : <button className="text-btn" onClick={() => setStep(step - 1)}>{o.back}</button>}
          <button className="btn primary" onClick={() => last ? finish() : setStep(step + 1)}>
            {step === 0 ? o.start : last ? o.finish : o.next}
          </button>
        </div>
      </div>
    </div>
  );
}
