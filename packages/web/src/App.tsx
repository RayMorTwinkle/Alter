import { Bell, Binoculars, Desktop, GearSix, Brain, CalendarBlank, ChatCircle, ListChecks, Notebook, SealCheck, SignOut, UserCircle, Laptop } from "@phosphor-icons/react";
import { useCallback, useEffect, useReducer, useState } from "react";
import { api, connect, gatewayApi, Unauthorized } from "./api.ts";
import { AgendaPanel } from "./components/Agenda.tsx";
import { Chat } from "./components/Chat.tsx";
import { Login } from "./components/Login.tsx";
import { GatewayLogin } from "./components/GatewayLogin.tsx";
import { AccountSheet } from "./components/Account.tsx";
import { LocalPage, Onboarding } from "./components/LocalNode.tsx";
import { desktop } from "./desktop.ts";
import { NodesSheet } from "./components/Nodes.tsx";
import { MemoryPanel } from "./components/Memory.tsx";
import { ApprovalsPanel, LedgerPanel, TasksPanel } from "./components/Panels.tsx";
import { NotificationsSheet, PageMode, TaskSheet } from "./components/Sheets.tsx";
import { clock } from "./format.ts";
import { SettingsSheet, type ConsoleTab } from "./components/Settings.tsx";
import { I18n, useT } from "./i18n.tsx";
import { initialState, reduce, userPending } from "./store.ts";
import type { ApprovalDecision, FeishuPairing, GatewayUser, HeartbeatView } from "./types.ts";
import { defaultLocale, strings, type Locale } from "./strings.ts";

// "gateway-out" means a multi-user gateway sits in front and wants a username; "out" is the single-owner password page.
type Auth = "checking" | "out" | "gateway-out" | "in";
type Tab = "chat" | "tasks" | "approvals" | "agenda" | "memory" | "ledger";
// Main-column views reached from the sidebar on wide screens and in the Mac app.
type View = "chat" | "local" | "nodes";

export function App() {
  const [locale, setLocale] = useState<Locale>(defaultLocale);
  const [auth, setAuth] = useState<Auth>("checking");
  const [user, setUser] = useState<GatewayUser | null>(null);
  const t = strings[locale];

  useEffect(() => {
    document.documentElement.lang = locale === "hant" ? "zh-Hant" : "zh-Hans";
    try { localStorage.setItem("alter.locale", locale); } catch { /* storage unavailable */ }
  }, [locale]);

  // Without a gateway, /gateway/me falls through to the page itself and fails to parse, which reads as "no gateway".
  useEffect(() => {
    api.state().then(
      () => gatewayApi.me().then(setUser, () => setUser(null)).finally(() => setAuth("in")),
      err => err instanceof Unauthorized
        ? gatewayApi.me().then(me => { setUser(me); setAuth("in"); }, gwErr => setAuth(gwErr instanceof Unauthorized ? "gateway-out" : "out"))
        : setAuth("in"));
  }, []);
  const onSignedOut = useCallback(() => setAuth(user ? "gateway-out" : "out"), [user]);
  // Signed in inside the Mac app: let it pair this computer as a node if it is not paired yet.
  useEffect(() => {
    if (auth === "in" && user && desktop) desktop.signedIn().catch(err => console.error("Desktop pairing failed", err));
  }, [auth, user]);

  return (
    <I18n.Provider value={t}>
      {auth === "checking" && <div className="splash"><span className="wordmark large">Alter</span></div>}
      {auth === "out" && <Login onDone={() => setAuth("in")} />}
      {auth === "gateway-out" && <GatewayLogin onDone={me => { setUser(me); setAuth("in"); }} />}
      {auth === "in" && (
        <Workspace user={user} onSignedOut={onSignedOut}
          onToggleLocale={() => setLocale(locale === "hant" ? "hans" : "hant")} />
      )}
    </I18n.Provider>
  );
}

function Workspace({ user, onSignedOut, onToggleLocale }: { user: GatewayUser | null; onSignedOut: () => void; onToggleLocale: () => void }) {
  const t = useT();
  const [state, dispatch] = useReducer(reduce, initialState);
  const [tab, setTab] = useState<Tab>("chat");
  const [side, setSide] = useState<Exclude<Tab, "chat">>("tasks");
  const [openTask, setOpenTask] = useState<string | null>(null);
  const [showNodes, setShowNodes] = useState(false);
  const [showAccount, setShowAccount] = useState(false);
  const [view, setView] = useState<View>("chat");
  useEffect(() => desktop?.onNavigate?.(setView), []);
  const nodeInfo = {
    total: state.nodes?.length ?? 1,
    online: state.nodes?.filter(n => n.online).length ?? 0,
  };
  const [consoleTab, setConsoleTab] = useState<ConsoleTab | null>(null);
  const awaiting = state.extPlugins.find(p => p.pending);
  const [heartbeat, setHeartbeat] = useState<HeartbeatView | null>(null);
  const [heartbeatTick, setHeartbeatTick] = useState(0);
  const [showNotices, setShowNotices] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => connect(dispatch, onSignedOut), [onSignedOut]);
  useEffect(() => {
    if (!showNodes && state.nodes === null) api.nodes().then(nodes => dispatch({ type: "nodes", nodes }), () => {});
  }, [showNodes, state.nodes]);
  useEffect(() => { api.heartbeat().then(setHeartbeat, () => setHeartbeat(null)); }, [state.heartbeatTick, heartbeatTick]);

  // The code rotates every 10 minutes until the owner pairs; a 404 means Feishu is not configured.
  // Connecting the account leaves the page for Feishu and returns to "/", which refetches.
  const [feishu, setFeishu] = useState<FeishuPairing | null>(null);
  const [feishuTick, setFeishuTick] = useState(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () => api.feishu().then(status => {
      setFeishu(status);
      if (!status.paired) timer = setTimeout(poll, 15_000);
    }, () => setFeishu(null));
    void poll();
    return () => clearTimeout(timer);
  }, [feishuTick]);
  const onDisconnectFeishu = () => {
    if (confirm(t.feishuDisconnectConfirm)) void guard(() => api.disconnectFeishu()).then(() => setFeishuTick(n => n + 1), () => {});
  };

  const waiting = userPending(state).length;
  useEffect(() => {
    const prefix = waiting ? `(${waiting}) ` : state.busy ? "· " : "";
    document.title = `${prefix}Alter`;
  }, [waiting, state.busy]);

  const guard = useCallback(async (work: () => Promise<unknown>) => {
    setError("");
    try {
      await work();
    } catch (err) {
      if (err instanceof Unauthorized) onSignedOut();
      else setError((err as Error).message);
      throw err;
    }
  }, [onSignedOut]);

  const onSend = (text: string, file?: File) => guard(() => file ? api.upload(file, text) : api.send(text));
  const onAnswer = (id: string, decision: ApprovalDecision, note?: string) => guard(() => api.answer(id, decision, note));
  const onStop = () => void guard(() => api.stop()).catch(() => {});
  const onLogout = () => void (user ? gatewayApi.logout() : api.logout()).finally(onSignedOut);
  const notices = state.notifications ?? [];
  const unread = notices.filter(item => item.status === "unread");
  // Opening the list counts as reading it; this is the funnel's "opened" step.
  const openNotices = () => {
    setShowNotices(true);
    for (const item of unread) void api.updateNotification(item.id, { status: "read" }).catch(() => {});
  };
  const onFeedback = (id: string, feedback: "useful" | "useless") => void guard(() => api.updateNotification(id, { feedback })).catch(() => {});

  const panels = {
    tasks: <TasksPanel tasks={state.tasks} leases={state.leases} watches={state.watches ?? []} onOpen={setOpenTask}
      onCancelWatch={id => void guard(() => api.cancelWatch(id)).catch(() => {})} />,
    approvals: <ApprovalsPanel pending={state.pending} onAnswer={onAnswer} />,
    agenda: state.agenda && <AgendaPanel agenda={state.agenda} schedules={state.schedules ?? []}
      onPause={(id, paused) => void guard(() => api.pauseSchedule(id, paused)).catch(() => {})}
      onDelete={id => void guard(() => api.deleteSchedule(id)).catch(() => {})} />,
    memory: <MemoryPanel view={state.memory}
      onUpdate={(id, patch) => guard(() => api.updateMemory(id, patch))} onDelete={id => guard(() => api.deleteMemory(id))} />,
    ledger: <LedgerPanel ledger={state.ledger} onOpen={setOpenTask} />,
  };
  const tabs: { id: Tab; label: string; icon: typeof ChatCircle; count?: number }[] = [
    { id: "chat", label: t.conversation, icon: ChatCircle },
    { id: "tasks", label: t.tasks, icon: ListChecks, count: state.tasks.filter(task => task.status === "running").length },
    { id: "approvals", label: t.approvals, icon: SealCheck, count: waiting },
    ...state.agenda ? [{ id: "agenda" as const, label: t.agenda, icon: CalendarBlank }] : [],
    { id: "memory", label: t.memory, icon: Brain, count: (Array.isArray(state.memory?.entries) ? state.memory.entries : []).filter(item => item.status === "pending").length },
    { id: "ledger", label: t.ledger, icon: Notebook },
  ];

  const status = (
    <span className={`status ${state.connection !== "open" ? "lost" : state.busy ? "busy" : ""}`}>
      <i /><span className="status-text">{state.connection === "lost" ? t.offline : state.busy ? t.thinking : t.idle}</span>
    </span>
  );
  const nextHeartbeat = heartbeat?.enabled && (heartbeat.nextAt || heartbeat.report?.paused) ? (
    <button className="next-heartbeat" onClick={() => setConsoleTab("proactive")} title={t.heartbeat.title}>
      <Binoculars /><span className="label">{t.heartbeat.next}</span> {heartbeat.nextAt ? clock(heartbeat.nextAt) : t.heartbeat.paused}
    </button>
  ) : null;
  const feishuState = <>
    {feishu && !feishu.paired && (
      <span className="pair-code" title={t.feishuPairHint}>
        <span className="pair-label">{t.feishuPair}</span>
        <b>{feishu.code.slice(0, 3)} {feishu.code.slice(3)}</b>
      </span>
    )}
    {feishu?.paired && !feishu.account.connected && (
      <a className="text-btn" href="/api/feishu/oauth/start" title={t.feishuConnectHint}>{t.feishuConnect}</a>
    )}
    {feishu?.paired && feishu.account.connected && (
      <button className="pair-code" onClick={onDisconnectFeishu} title={t.feishuDisconnect}>
        <span className="pair-label">{t.viaFeishu}</span><b>{feishu.account.name ?? t.feishuConnected}</b>
      </button>
    )}
  </>;
  const go = (next: View) => { setView(next); setTab("chat"); };

  return (
    <div className={`app tab-${tab} view-${view}`}>
      <nav className="nav" aria-label="Alter">
        <div className="nav-head">
          <span className="wordmark">Alter</span>
          {status}
        </div>
        <div className="nav-items">
          <NavItem icon={ChatCircle} label={t.conversation} active={view === "chat"} onClick={() => go("chat")}
            count={waiting || undefined} alert={waiting > 0} />
          {desktop && <NavItem icon={Laptop} label={t.local.open} active={view === "local"} onClick={() => go("local")} />}
          <NavItem icon={Desktop} label={t.nodes.title} active={view === "nodes"} onClick={() => go("nodes")}
            meta={nodeInfo.total ? `${nodeInfo.online}/${nodeInfo.total}` : undefined} />
          <NavItem icon={Bell} label={t.notifications} onClick={openNotices} count={unread.length || undefined} alert={unread.length > 0} />
        </div>
        <div className="nav-foot">
          {nextHeartbeat}
          {feishuState}
          <NavItem icon={GearSix} label={t.console.title} onClick={() => setConsoleTab("capabilities")} alert={!!awaiting} count={awaiting ? 1 : undefined} />
          {user
            ? <NavItem icon={UserCircle} label={user.username} onClick={() => setShowAccount(true)} />
            : <NavItem icon={SignOut} label={t.logout} onClick={onLogout} />}
        </div>
      </nav>

      <div className="main">
      <header className="topbar">
        <span className="wordmark">Alter</span>
        {status}
        {nextHeartbeat}
        <div className="topbar-actions">
          {feishuState}
          <button className="icon-btn ghost bell" onClick={openNotices} title={t.notifications} aria-label={t.notifications}>
            <Bell />{unread.length > 0 && <span className="badge">{unread.length}</span>}
          </button>
          {nodeInfo.total > 0
            ? <button className="icon-btn ghost bell" onClick={() => setShowNodes(true)} title={t.nodes.title} aria-label={t.nodes.title}>
                <Desktop />{nodeInfo.online > 0 && <span className="count badge-dot">{nodeInfo.online}</span>}
              </button>
            : <button className="text-btn" onClick={() => setShowNodes(true)} title={t.nodes.title}>{t.nodes.connect}</button>}
          <button className="icon-btn ghost bell" onClick={() => setConsoleTab("capabilities")}
            title={t.console.title} aria-label={t.console.title}>
            <GearSix />{awaiting && <span className="badge">!</span>}
          </button>
          {user
            ? <button className="icon-btn ghost" onClick={() => setShowAccount(true)} title={t.gw.account} aria-label={t.gw.account}><UserCircle /></button>
            : <button className="icon-btn ghost" onClick={onLogout} title={t.logout} aria-label={t.logout}><SignOut /></button>}
        </div>
      </header>

      {error && <div className="toast" role="alert" onClick={() => setError("")}>{t.error}：{error}</div>}
      {awaiting && consoleTab !== "capabilities" && (
        <div className="install-banner" role="status">
          <span>{t.ext.pendingBanner(awaiting.pending!.manifest.displayName)}</span>
          <button className="text-btn" onClick={() => setConsoleTab("capabilities")}>{t.ext.review}</button>
        </div>
      )}

      {view === "local" && desktop && <LocalPage />}
      {view === "nodes" && (
        <PageMode.Provider value={true}>
          <NodesSheet liveNodes={state.nodes} onNodesChanged={nodes => dispatch({ type: "nodes", nodes })} onClose={() => go("chat")} gateway={!!user} />
        </PageMode.Provider>
      )}
      <main className="workspace">
        <Chat state={state} onSend={onSend} onStop={onStop} onAnswer={onAnswer} onOpenTask={setOpenTask} />
        <aside className="side">
          <nav className="side-tabs" role="tablist">
            {tabs.slice(1).map(({ id, label, count }) => (
              <button key={id} role="tab" aria-selected={side === id} className={side === id ? "active" : ""}
                onClick={() => setSide(id as typeof side)}>
                {label}{count ? <span className={id === "approvals" ? "badge" : "count"}>{count}</span> : null}
              </button>
            ))}
          </nav>
          {panels[side]}
        </aside>
        {tab !== "chat" && <section className="mobile-panel">{panels[tab]}</section>}
      </main>

      <nav className="tabbar" role="tablist">
        {tabs.map(({ id, label, icon: Icon, count }) => (
          <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}>
            <span className="tab-icon"><Icon weight={tab === id ? "fill" : "regular"} />
              {count ? <span className={id === "approvals" ? "badge dot" : "count dot"}>{count}</span> : null}</span>
            <span>{label}</span>
          </button>
        ))}
      </nav>
      </div>

      {desktop && <Onboarding />}
      {openTask && <TaskSheet taskId={openTask} task={state.tasks.find(task => task.taskId === openTask)} onClose={() => setOpenTask(null)} />}
      {consoleTab && (
        <SettingsSheet
          initialTab={consoleTab}
          onClose={() => setConsoleTab(null)}
          onToggleLocale={onToggleLocale}
          onOpenNodes={() => setShowNodes(true)}
          extPlugins={state.extPlugins}
          user={user}
          heartbeat={heartbeat}
          onHeartbeatChange={() => setHeartbeatTick(n => n + 1)}
        />
      )}
      {showNodes && (
        <NodesSheet
          liveNodes={state.nodes}
          onNodesChanged={nodes => dispatch({ type: "nodes", nodes })}
          onClose={() => setShowNodes(false)}
          gateway={!!user}
        />
      )}
      {showAccount && user && <AccountSheet user={user} onLogout={onLogout} onClose={() => setShowAccount(false)} />}
      {showNotices && <NotificationsSheet items={notices} onClose={() => setShowNotices(false)} onFeedback={onFeedback} />}
    </div>
  );
}

function NavItem({ icon: Icon, label, active, onClick, count, alert, meta }: {
  icon: typeof ChatCircle; label: string; active?: boolean; onClick: () => void; count?: number; alert?: boolean; meta?: string;
}) {
  return (
    <button className={`nav-item${active ? " active" : ""}`} onClick={onClick} aria-current={active ? "page" : undefined}>
      <Icon weight={active ? "fill" : "regular"} />
      <span className="nav-label">{label}</span>
      {meta && <small>{meta}</small>}
      {count ? <span className={alert ? "badge" : "count"}>{count}</span> : null}
    </button>
  );
}
