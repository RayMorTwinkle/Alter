import { Bell, Binoculars, Desktop, GearSix, Brain, CalendarBlank, ChatCircle, List, ListChecks, Notebook, PuzzlePiece, SealCheck, ShieldCheck, SidebarSimple, SignOut, UserCircle } from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useReducer, useState } from "react";
import { api, connect, gatewayApi, Unauthorized } from "./api.ts";
import { AgendaPanel } from "./components/Agenda.tsx";
import { Chat } from "./components/Chat.tsx";
import { Login } from "./components/Login.tsx";
import { GatewayLogin } from "./components/GatewayLogin.tsx";
import { AccountSheet } from "./components/Account.tsx";
import { LocalPage, Onboarding } from "./components/LocalNode.tsx";
import { desktop, desktopError } from "./desktop.ts";
import { ComputersPage } from "./components/Nodes.tsx";
import { AdminPanel } from "./components/Admin.tsx";
import { MemoryPanel } from "./components/Memory.tsx";
import { ApprovalsPanel, LedgerPanel, NodeNames, TasksPanel } from "./components/Panels.tsx";
import { NotificationsSheet, PageMode, TaskSheet } from "./components/Sheets.tsx";
import { clock } from "./format.ts";
import { CapabilitiesPage, SettingsPage, type SettingsSection } from "./components/Settings.tsx";
import { I18n, useT } from "./i18n.tsx";
import { initialState, reduce, userPending, type Action } from "./store.ts";
import type { ApprovalDecision, GatewayUser, HeartbeatView, HistoryKind } from "./types.ts";
import { defaultLocale, strings, type Locale } from "./strings.ts";
import { Lead } from "./components/Ui.tsx";

// "gateway-out" means a multi-user gateway sits in front and wants a username; "out" is the single-owner password page.
type Auth = "checking" | "out" | "gateway-out" | "in";
type Tab = "chat" | "tasks" | "approvals" | "agenda" | "memory" | "ledger";
// Main-column views reached from the navigation; the right side panel belongs to the chat view.
type View = "chat" | "computers" | "capabilities" | "settings" | "admin" | "account";

export function App() {
  const [locale, setLocale] = useState<Locale>(defaultLocale);
  const [auth, setAuth] = useState<Auth>("checking");
  const [user, setUser] = useState<GatewayUser | null>(null);
  const [setup, setSetup] = useState({ busy: false, error: "" });
  const t = strings[locale];

  useEffect(() => {
    document.documentElement.lang = locale === "hant" ? "zh-Hant" : "zh-Hans";
    try { localStorage.setItem("alter.locale", locale); } catch { /* storage unavailable */ }
  }, [locale]);

  const signInDesktop = useCallback(async () => {
    setSetup({ busy: true, error: "" });
    try {
      if (await desktop?.signedIn()) location.replace("/app");
      else if (location.pathname === "/gateway/desktop/app" && (await gatewayApi.me()).brain?.online) location.replace("/app");
      else setSetup({ busy: false, error: "" });
    } catch (error) { setSetup({ busy: false, error: desktopError(error) }); }
  }, []);
  const enter = useCallback((me: GatewayUser, error = "") => {
    setUser(me);
    setAuth("in");
    if (desktop && !error) void signInDesktop();
    else setSetup({ busy: false, error });
  }, [signInDesktop]);

  // Without a gateway, /gateway/me falls through to the SPA and fails to parse.
  useEffect(() => {
    api.state().then(
      () => gatewayApi.me().then(enter, () => setAuth("in")),
      err => gatewayApi.me().then(enter, gwErr => setAuth(gwErr instanceof Unauthorized ? "gateway-out" : err instanceof Unauthorized ? "out" : "in")));
  }, [enter]);
  const onSignedOut = useCallback(() => setAuth(user ? "gateway-out" : "out"), [user]);
  const localSetup = desktop?.brain && user?.brain?.online === false;

  return (
    <I18n.Provider value={t}>
      {auth === "checking" && <div className="splash"><span className="wordmark large">Alter</span></div>}
      {auth === "out" && <Login onDone={() => setAuth("in")} />}
      {auth === "gateway-out" && <GatewayLogin onDone={enter} />}
      {auth === "in" && localSetup && (
        <LocalPage brainSetup={{ ...setup, retry: signInDesktop }} onLogout={() => void gatewayApi.logout().then(onSignedOut,
          error => setSetup({ busy: false, error: desktopError(error) }))} />
      )}
      {auth === "in" && !localSetup && (
        <Workspace user={user} onSignedOut={onSignedOut}
          onToggleLocale={() => setLocale(locale === "hant" ? "hans" : "hant")} pairingError={setup.error} />
      )}
    </I18n.Provider>
  );
}

function Workspace({ user, onSignedOut, onToggleLocale, pairingError }: {
  user: GatewayUser | null; onSignedOut: () => void; onToggleLocale: () => void; pairingError: string;
}) {
  const t = useT();
  const [state, dispatch] = useReducer(reduce, initialState);
  const [tab, setTab] = useState<Tab>("chat");
  const [side, setSide] = useState<Exclude<Tab, "chat">>("tasks");
  const [sideOpen, setSideOpen] = useState(() => { try { return localStorage.getItem("alter.side") !== "closed"; } catch { return true; } });
  const [navOpen, setNavOpen] = useState(false);
  const [openTask, setOpenTask] = useState<string | null>(null);
  const [view, setView] = useState<View>("chat");
  const [section, setSection] = useState<SettingsSection>("models");
  useEffect(() => desktop?.onNavigate?.(next => setView(next === "local" || next === "nodes" ? "computers" : next)), []);
  useEffect(() => { try { localStorage.setItem("alter.side", sideOpen ? "open" : "closed"); } catch { /* storage unavailable */ } }, [sideOpen]);
  const nodeInfo = {
    total: state.nodes?.length ?? 0,
    online: state.nodes?.filter(n => n.online).length ?? 0,
  };
  const awaiting = state.extPlugins.find(p => p.pending);
  const [heartbeat, setHeartbeat] = useState<HeartbeatView | null>(null);
  const [heartbeatTick, setHeartbeatTick] = useState(0);
  const [showNotices, setShowNotices] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => connect(dispatch, onSignedOut), [onSignedOut]);
  useEffect(() => {
    if (state.nodes === null) api.nodes().then(nodes => dispatch({ type: "nodes", nodes }), () => {});
  }, [state.nodes]);
  useEffect(() => { api.heartbeat().then(setHeartbeat, () => setHeartbeat(null)); }, [state.heartbeatTick, heartbeatTick]);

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
  const go = (next: View, settingsSection?: SettingsSection) => {
    setView(next);
    setTab("chat");
    setNavOpen(false);
    if (settingsSection) setSection(settingsSection);
  };

  const older = (kind: HistoryKind) => {
    const cursor = state.more?.[kind];
    return cursor ? () => guard(async () => {
      const page = await api.history(kind, cursor);
      dispatch({ type: "older", kind, items: page.items, more: page.more } as Action);
    }).catch(() => {}) : undefined;
  };
  const panels = {
    tasks: <TasksPanel tasks={state.tasks} leases={state.leases} watches={state.watches ?? []} onOpen={setOpenTask}
      onCancelWatch={id => void guard(() => api.cancelWatch(id)).catch(() => {})} onOlder={older("tasks")} />,
    approvals: <ApprovalsPanel pending={state.pending} onAnswer={onAnswer} />,
    agenda: state.agenda && <AgendaPanel agenda={state.agenda} schedules={state.schedules ?? []}
      onPause={(id, paused) => void guard(() => api.pauseSchedule(id, paused)).catch(() => {})}
      onDelete={id => void guard(() => api.deleteSchedule(id)).catch(() => {})} />,
    memory: <MemoryPanel view={state.memory}
      onUpdate={(id, patch) => guard(() => api.updateMemory(id, patch))} onDelete={id => guard(() => api.deleteMemory(id))} />,
    ledger: <LedgerPanel ledger={state.ledger} onOpen={setOpenTask} onOlder={older("ledger")} />,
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
  // Patrol belongs with what the Brain is doing, so it heads the side panel rather than the navigation.
  const patrol = heartbeat?.enabled && (heartbeat.nextAt || heartbeat.report?.paused) ? (
    <button className="next-heartbeat" onClick={() => go("settings", "proactive")} title={t.heartbeat.title}>
      <Binoculars />{heartbeat.nextAt ? t.shell.nextPatrol(clock(heartbeat.nextAt)) : t.shell.patrolPaused}
    </button>
  ) : null;

  const nodeNames = useMemo(() => Object.fromEntries((state.nodes ?? []).map(node => [node.id, node.name])), [state.nodes]);
  return (
    <NodeNames.Provider value={nodeNames}>
    <div className={`app tab-${tab} view-${view}${sideOpen ? "" : " side-closed"}${navOpen ? " nav-open" : ""}`}>
      <nav className="nav" aria-label="Alter">
        <div className="nav-head">
          <span className="wordmark">Alter</span>
          {status}
        </div>
        <div className="nav-items">
          <NavItem icon={ChatCircle} label={t.shell.chat} active={view === "chat"} onClick={() => go("chat")}
            count={waiting || undefined} alert={waiting > 0} />
          <NavItem icon={Desktop} label={t.shell.computers} active={view === "computers"} onClick={() => go("computers")}
            meta={nodeInfo.total ? `${nodeInfo.online}/${nodeInfo.total}` : undefined} />
          <NavItem icon={PuzzlePiece} label={t.shell.capabilities} active={view === "capabilities"} onClick={() => go("capabilities")}
            alert={!!awaiting} count={awaiting ? 1 : undefined} />
          <NavItem icon={GearSix} label={t.shell.settings} active={view === "settings"} onClick={() => go("settings")} />
          {user?.role === "admin" && <>
            <hr />
            <NavItem icon={ShieldCheck} label={t.shell.admin} active={view === "admin"} onClick={() => go("admin")} />
          </>}
        </div>
        <div className="nav-foot">
          {user
            ? <NavItem icon={UserCircle} label={user.username} active={view === "account"} onClick={() => go("account")} />
            : <NavItem icon={SignOut} label={t.logout} onClick={onLogout} />}
        </div>
      </nav>
      <div className="nav-scrim" onClick={() => setNavOpen(false)} />

      <div className="main">
        <header className="topbar">
          <button className="icon-btn ghost menu" onClick={() => setNavOpen(true)} aria-label={t.shell.menu}><List /></button>
          <span className="wordmark">Alter</span>
          {status}
          <div className="topbar-actions">
            <button className="icon-btn ghost bell" onClick={openNotices} title={t.notifications} aria-label={t.notifications}>
              <Bell />{unread.length > 0 && <span className="badge">{unread.length}</span>}
            </button>
            {view === "chat" && (
              <button className="icon-btn ghost side-toggle" onClick={() => setSideOpen(!sideOpen)}
                title={sideOpen ? t.shell.hideSide : t.shell.showSide} aria-label={sideOpen ? t.shell.hideSide : t.shell.showSide}>
                <SidebarSimple mirrored />
              </button>
            )}
          </div>
        </header>

        {error && <div className="toast" role="alert" onClick={() => setError("")}>{t.error}：{error}</div>}
        {pairingError && <div className="toast" role="alert" onClick={() => go("computers")}>{pairingError}</div>}
        {awaiting && view !== "capabilities" && (
          <div className="install-banner" role="status">
            <span>{t.ext.pendingBanner(awaiting.pending!.manifest.displayName)}</span>
            <button className="text-btn" onClick={() => go("capabilities")}>{t.ext.review}</button>
          </div>
        )}

        {view === "computers" && <ComputersPage liveNodes={state.nodes} onNodesChanged={nodes => dispatch({ type: "nodes", nodes })} gateway={!!user} />}
        {view === "capabilities" && <CapabilitiesPage extPlugins={state.extPlugins} onOpenComputers={() => go("computers")} />}
        {view === "settings" && <SettingsPage section={section} onToggleLocale={onToggleLocale} user={user}
          heartbeat={heartbeat} onHeartbeatChange={() => setHeartbeatTick(n => n + 1)} />}
        {view === "admin" && user?.role === "admin" && (
          <section className="page wide">
            <header className="page-head"><h1>{t.shell.admin}</h1><Lead text={t.shell.adminLead} /></header>
            <div className="page-body"><AdminPanel selfId={user.id} /></div>
          </section>
        )}
        {view === "account" && user && (
          <PageMode.Provider value={true}><AccountSheet user={user} onLogout={onLogout} onClose={() => go("chat")} /></PageMode.Provider>
        )}
        {view === "chat" && (
          <main className="workspace">
            <Chat state={state} onSend={onSend} onStop={onStop} onAnswer={onAnswer} onOpenTask={setOpenTask} onOlder={older("timeline")} />
            <aside className="side">
              {patrol && <div className="side-head">{patrol}</div>}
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
        )}

        {view === "chat" && (
          <nav className="tabbar" role="tablist">
            {tabs.map(({ id, label, icon: Icon, count }) => (
              <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}>
                <span className="tab-icon"><Icon weight={tab === id ? "fill" : "regular"} />
                  {count ? <span className={id === "approvals" ? "badge dot" : "count dot"}>{count}</span> : null}</span>
                <span>{label}</span>
              </button>
            ))}
          </nav>
        )}
      </div>

      {desktop && <Onboarding />}
      {openTask && <TaskSheet taskId={openTask} task={state.tasks.find(task => task.taskId === openTask)} onClose={() => setOpenTask(null)} />}
      {showNotices && <NotificationsSheet items={notices} onClose={() => setShowNotices(false)} onFeedback={onFeedback} onOlder={older("notifications")} />}
    </div>
    </NodeNames.Provider>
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
