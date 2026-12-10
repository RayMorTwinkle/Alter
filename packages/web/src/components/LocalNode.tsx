import { CaretLeft, FolderSimple, GearSix, Plus, TerminalWindow, X } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { gatewayApi } from "../api.ts";
import { desktop, desktopError, type DesktopBrainStatus, type DesktopNodeStatus, type DesktopOptions, type HarnessInfo, type UpdateState } from "../desktop.ts";
import { useT } from "../i18n.tsx";
import type { Node } from "../types.ts";
import { ItemIcon, Section, SettingRow, Switch } from "./Ui.tsx";

// Everything here runs only inside the Mac app, where `desktop` is defined.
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
  if (status.upgrade) return "upgrade" as const;
  if (!running) return status.state === "配对被拒绝" ? "rejected" as const : "stopped" as const;
  return status.state === "在线" ? "online" as const : "connecting" as const;
}

type NodeHarness = Node["harnesses"][number];

function Agents({ states }: { states?: NodeHarness[] }) {
  const t = useT().local;
  const n = useT().nodes;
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
      {!items && !error && <p className="group-hint">{t.checking}</p>}
      {items && (
        <ul className="list">
          {/* Built-in pi is always listed; other agents only when this Mac already has them. */}
          {items.filter(h => h.installed || h.installable).map(h => {
            // Installed is not enough: the node also reports agents that still need a login or a model.
            const setup = states?.find(x => x.id === h.id && x.state === "needs_setup");
            return (
              <li key={h.id} className="list-row">
                <ItemIcon icon={TerminalWindow} state={h.installed && !setup ? "on" : "off"} />
                <span className="list-main">
                  <span className="list-title"><b>{h.name}</b>{h.installed && <small>{h.version ?? t.unknownVersion}</small>}</span>
                  <span className="list-meta" title={h.path ?? undefined}>
                    {!h.installed ? t.missing : setup ? setup.reason ?? n.needsSetup : h.managed ? t.managed : t.system}
                  </span>
                </span>
                <span className="list-trail">
                  {h.installed
                    ? <span className={`tag${setup ? " muted" : ""}`}>{setup ? n.needsSetup : n.ready}</span>
                    : h.installable
                    ? <button className="btn" disabled={!!installing} onClick={() => void install(h.id)}>{installing === h.id ? t.installing : t.install}</button>
                    : <span className="tag muted">{t.manual}</span>}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {(installing || log.length > 0) && <pre ref={tail} className="install-log">{log.join("\n") || t.starting}</pre>}
      {error && <p className="form-error">{error}</p>}
    </>
  );
}

function useFolders(roots: string[], onChange: (roots: string[]) => void) {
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
  return { busy, error, save, add: node.chooseFolders && node.setRoots ? add : undefined };
}

function Folders({ roots, onChange, withAdd = true }: { roots: string[]; onChange: (roots: string[]) => void; withAdd?: boolean }) {
  const t = useT().local;
  const editable = !!bridge().node.setRoots;
  const { busy, error, save, add } = useFolders(roots, onChange);
  return (
    <>
      <ul className="list">
        {roots.map(root => (
          <li key={root} className="list-row">
            <ItemIcon icon={FolderSimple} state="on" />
            <span className="list-main"><span className="list-title"><b className="mono" title={root}>{homePath(root) === "~" ? t.homeFolder : homePath(root)}</b></span></span>
            {editable && (
              <span className="list-trail row-actions">
                <button className="icon-btn" disabled={busy || roots.length === 1} aria-label={t.removeFolder}
                  title={roots.length === 1 ? t.lastFolder : t.removeFolder} onClick={() => void save(roots.filter(r => r !== root))}><X /></button>
              </span>
            )}
          </li>
        ))}
        {withAdd && add && (
          <li>
            <button className="list-row add-row" disabled={busy} onClick={() => void add()}>
              <span className="add-icon"><Plus /></span>
              <span className="list-main"><span className="list-title"><b>{t.addFolder}</b></span></span>
            </button>
          </li>
        )}
      </ul>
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
    <Section title={t.version}>
      <ul className="list">
        <SettingRow title={`Alter ${state.current}`} hint={line ?? undefined}>
        {status === "ready"
          ? <button className="btn primary" onClick={() => void run(() => updates.install())}>{t.restartToUpdate}</button>
          : <button className="text-btn" disabled={["checking", "available", "downloading", "installing"].includes(status)}
              onClick={() => void run(() => updates.check().then(setState))}>{status === "error" ? t.retry : t.checkUpdates}</button>}
        </SettingRow>
      </ul>
      {status === "downloading" && state.progress !== null &&
        <div className="update-progress" role="progressbar" aria-valuenow={Math.round(state.progress * 100)}><i style={{ width: `${state.progress * 100}%` }} /></div>}
      {status === "ready" && state.notes && <p className="group-hint update-notes">{state.notes}</p>}
      {(error || state.error) && <p className="form-error">{error || state.error}</p>}
    </Section>
  );
}

type BrainSetup = { busy: boolean; error: string; retry: () => Promise<void> };

function LocalBrain({ setup }: { setup?: BrainSetup }) {
  const all = useT();
  const { brain: t, retry, startingNode } = all.local;
  const ready = all.nodes.ready;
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
  const relayOn = status?.relay === "connected";
  return (
    <Section title={t.title} hint={canMove || status?.enabled ? t.lead : undefined}>
      {status?.enabled ? (
        <ul className="list">
          <SettingRow title={status.running ? t.running : t.stopped} hint={[t.relay[status.relay], status.version && t.version(status.version)].filter(Boolean).join(" · ")}>
            <span className={`tag${status.running && relayOn ? "" : " muted"}`}>{status.running && relayOn ? ready : t.relay[status.relay]}</span>
          </SettingRow>
        </ul>
      ) : canMove && <p className="group-hint">{t.caveat}</p>}
      {(setup?.busy || busy) && <p className="group-hint" role="status">{canMove || busy ? t.enabling : startingNode}</p>}
      {(setup?.error || error) && <p className="form-error" role="alert">{setup?.error || error}</p>}
      {setup
        ? <div className="form-actions start"><button className="btn" disabled={setup.busy} onClick={() => void setup.retry()}>{retry}</button></div>
        : status?.enabled ? <p className="group-hint">{t.cloudUnavailable}</p>
        : <div className="form-actions start"><button className="btn" disabled={busy} onClick={() => void move()}>{t.enable}</button></div>}
    </Section>
  );
}

// This Mac's folders and background behaviour, shown in Settings → Nodes; only the Mac app can change them.
export function LocalNodeSettings() {
  const t = useT().local;
  const { status, setStatus, error, setError, refresh } = useNodeStatus();
  const [busy, setBusy] = useState(false);
  async function setOption(key: keyof DesktopOptions, value: boolean) {
    setBusy(true);
    setError("");
    try { await bridge().node.setOptions({ [key]: value }); await refresh(); }
    catch (err) { setError(desktopError(err)); }
    finally { setBusy(false); }
  }
  if (!status) return null;
  return <>
    {error && <p className="form-error">{error}</p>}
    {status.paired && (
      <Section title={t.roots} count={status.roots.length} hint={t.foldersHint}>
        <Folders roots={status.roots} onChange={roots => setStatus({ ...status, roots })} />
      </Section>
    )}
    <Section title={t.background}>
      <ul className="list">
        <SettingRow title={t.autostart} hint={t.autostartHelp}>
          <Switch checked={status.options.autostart} disabled={busy} label={t.autostart} onChange={value => void setOption("autostart", value)} />
        </SettingRow>
        <SettingRow title={t.keepAlive} hint={t.keepAliveHelp}>
          <Switch checked={status.options.keepAlive} disabled={busy} label={t.keepAlive} onChange={value => void setOption("keepAlive", value)} />
        </SettingRow>
      </ul>
    </Section>
  </>;
}

// The Mac app's "This Mac" page: what Alter can do on this computer, then the controls behind it.
export function LocalPage({ onBack, children, brainSetup, onLogout, harnesses, onOpenSettings }: {
  onBack?: () => void; children?: ReactNode; brainSetup?: BrainSetup; onLogout?: () => void; harnesses?: NodeHarness[]; onOpenSettings?: () => void;
}) {
  const all = useT();
  const t = all.local;
  const { status, error, setError, refresh } = useNodeStatus();
  const [busy, setBusy] = useState(false);
  const node = bridge().node;

  async function act(work: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try { await work(); await refresh(); }
    catch (err) { setError(desktopError(err)); }
    finally { setBusy(false); }
  }
  const state = nodeState(status);
  const line = {
    online: status ? t.connectedTo(new URL(status.server).host) : "",
    connecting: t.startingNode, stopped: t.stopped, rejected: t.rejected, unpaired: t.unpaired, upgrade: status?.state ?? t.needsUpgrade,
  }[state];

  return (
    <section className="page wide local-page">
      {onBack && <button className="text-btn back" onClick={onBack}><CaretLeft />{all.shell.back}</button>}
      <header className="page-head detail-head">
        <h1>{status?.name ?? t.thisComputer}<span className={`status-pill${state === "online" ? " on" : state === "rejected" || state === "upgrade" ? " alert" : ""}`}>
          {state === "online" ? all.nodes.online : { connecting: t.startingNode, stopped: t.stopped, rejected: t.repair, unpaired: t.unpaired, upgrade: t.needsUpgrade }[state]}</span>
          {status?.paired && (
            state === "rejected" && node.repair
              ? <button className="btn primary head-action" disabled={busy} onClick={() => void act(() => node.repair!())}>{t.repair}</button>
              : status.pid
              ? <button className="btn quiet head-action" disabled={busy} onClick={() => void act(() => node.stop())}>{t.stop}</button>
              : <button className="btn primary head-action" disabled={busy} onClick={() => void act(() => node.start())}>{t.start}</button>
          )}
          {onOpenSettings && <button className="btn quiet head-action" onClick={onOpenSettings}><GearSix />{all.nodeSettings.open}</button>}
        </h1>
        <p className="page-lead">{state === "rejected" ? t.rejected : line}</p>
      </header>
      {error && <p className="form-error">{error}</p>}
      <div className="page-body">
        {brainSetup && <LocalBrain setup={brainSetup} />}
        <Section title={t.harnesses} hint={t.harnessesHint}><Agents states={harnesses} /></Section>
        {!brainSetup && bridge().brain && <LocalBrain />}
        {children}
        <Updates />
        {onLogout && <div className="form-actions start"><button className="btn" disabled={brainSetup?.busy} onClick={onLogout}>{all.gw.logout}</button></div>}
      </div>
    </section>
  );
}

// First run in the Mac app, right after this computer pairs: pick folders, check agents, done.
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
    { title: o.agentsTitle, body: o.agentsBody, content: <Agents /> },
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
