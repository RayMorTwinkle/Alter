import { Bell, Graph, Binoculars, Desktop, GearSix, Brain, CalendarBlank, ChatCircle, List, ListChecks, Notebook, PuzzlePiece, ShieldCheck, SidebarSimple, SignOut, UserCircle } from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { api, connect, gatewayApi, peek, Unauthorized } from "./api.ts";
import { AgendaPanel } from "./components/Agenda.tsx";
import { Chat } from "./components/Chat.tsx";
import { Login } from "./components/Login.tsx";
import { GatewayLogin, GatewaySetup } from "./components/GatewayLogin.tsx";
import { AccountSheet } from "./components/Account.tsx";
import { LocalPage, Onboarding } from "./components/LocalNode.tsx";
import { desktop, desktopError } from "./desktop.ts";
import { ComputersPage } from "./components/Nodes.tsx";
import { AdminPanel } from "./components/Admin.tsx";
import { MeshPage, type MeshJump } from "./components/Mesh.tsx";
import { MemoryPanel } from "./components/Memory.tsx";
import { LedgerPanel, NodeNames, stageOf, TasksPanel } from "./components/Panels.tsx";
import { TasksPage, type SessionFocus } from "./components/Sessions.tsx";
import { NotificationsSheet, PageMode } from "./components/Sheets.tsx";
import { NoticeLayer, NoticePopup } from "./components/LiveNotice.tsx";
import { clock } from "./format.ts";
import { SettingsPage, type SettingsSection } from "./components/Settings.tsx";
import { CapabilitiesPage } from "./components/Capabilities.tsx";
import { I18n, useT } from "./i18n.tsx";
import { initialState, reduce, userPending, type Action } from "./store.ts";
import type { ApprovalDecision, GatewayMode, GatewayUser, HeartbeatView, HistoryKind, Notification } from "./types.ts";
import { defaultLocale, strings, type Locale } from "./strings.ts";
import { Lead } from "./components/Ui.tsx";

// "gateway-out" means a multi-user gateway sits in front and wants a username; "out" is the single-owner password page.
type Auth = "checking" | "out" | "gateway-out" | "in" | "setup";
type Tab = "chat" | "tasks" | "agenda" | "memory" | "ledger";
// Main-column views reached from the navigation; the right side panel belongs to the chat view.
type View = "chat" | "tasks" | "computers" | "capabilities" | "settings" | "admin" | "account" | "mesh";

export function App() {
  const [locale, setLocale] = useState<Locale>(defaultLocale);
  // With the last session's account cached, the app opens at once and the check below confirms it in the background;
  // an expired session still drops to sign-in (and clears the cache).
  const [cachedUser] = useState(() => peek<GatewayUser>("/gateway/me") ?? null);
  const [auth, setAuth] = useState<Auth>(cachedUser ? "in" : "checking");
  const [user, setUser] = useState<GatewayUser | null>(cachedUser);
  const [gatewayMode, setGatewayMode] = useState<GatewayMode>();
  const [setup, setSetup] = useState({ busy: false, error: "" });
  const t = strings[locale];

  useEffect(() => {
    document.documentElement.lang = locale === "hant" ? "zh-Hant" : "zh-Hans";
    try { localStorage.setItem("alter.locale", locale); } catch { /* storage unavailable */ }
    // Inside the Android app, the node reports its settings and draws its own screens in the language chosen here.
    (globalThis as { AlterNode?: { setLocale?: (tag: string) => void } }).AlterNode?.setLocale?.(locale);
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
  // The probe only needs an auth answer: a tiny endpoint, asked alongside the gateway; the event stream brings the full state next.
  useEffect(() => {
    void Promise.allSettled([api.service(), gatewayApi.me()]).then(([brain, gateway]) => {
      if (gateway.status === "fulfilled") return enter(gateway.value);
      if (brain.status === "fulfilled") return setAuth("in");
      if (!(gateway.reason instanceof Unauthorized)) return setAuth(brain.reason instanceof Unauthorized ? "out" : "in");
      // A fresh server asks for its administrator first; otherwise the mode decides whether sign-up is offered.
      gatewayApi.info().then(info => { setGatewayMode(info.mode); setAuth(info.needsAdmin ? "setup" : "gateway-out"); },
        () => setAuth("gateway-out"));
    });
  }, [enter]);
  const onSignedOut = useCallback(() => setAuth(user ? "gateway-out" : "out"), [user]);
  const localSetup = desktop?.brain && user?.brain?.online === false;

  return (
    <I18n.Provider value={t}>
      {auth === "checking" && <div className="splash"><span className="wordmark large">Alter</span></div>}
      {auth === "out" && <Login onDone={() => setAuth("in")} />}
      {auth === "setup" && <GatewaySetup onDone={enter} />}
      {auth === "gateway-out" && <GatewayLogin mode={gatewayMode} onDone={enter} />}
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
  // Links from Feishu cards open a task directly: /app?task=<id>.
  const [linked] = useState(() => new URLSearchParams(location.search).get("task"));
  const [callPopup] = useState(() => { const p = new URLSearchParams(location.search); return p.get("popup") === "call" ? p.get("id") ?? "" : null; });
  const [focus, setFocus] = useState<SessionFocus | null>(() => linked ? { taskId: linked, at: Date.now() } : null);
  const [view, setView] = useState<View>(linked ? "tasks" : "chat");
  useEffect(() => { if (linked) history.replaceState(null, "", location.pathname); }, [linked]);
  const [section, setSection] = useState<SettingsSection>("models");
  // Every page change is a history entry, so the system back (Android, browser) returns to the previous page instead of
  // leaving the app.
  const restoring = useRef(false);
  useEffect(() => {
    history.replaceState({ view, section }, "");
    const onPop = (event: PopStateEvent) => {
      const page = event.state as { view?: View; section?: SettingsSection } | null;
      if (!page?.view) return;
      restoring.current = true;
      setView(page.view);
      if (page.section) setSection(page.section);
    };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);
  useEffect(() => {
    if (restoring.current) { restoring.current = false; return; }
    const page = history.state as { view?: View; section?: SettingsSection } | null;
    if (page?.view === view && page.section === section) return;
    history.pushState({ view, section }, "");
  }, [view, section]);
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
  const running = state.tasks.filter(task => stageOf(task) === "running").length;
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

  // A reply to a notification carries its id, so the Brain sees what it answers and the funnel counts it as acted on.
  const [replyTo, setReplyTo] = useState<Notification | null>(null);
  const onSend = (text: string, file?: File) => guard(async () => {
    if (file) await api.upload(file, text);
    else await api.send(text, replyTo?.id);
    setReplyTo(null);
  });
  const onReply = (item: Notification) => { setReplyTo(item); setShowNotices(false); go("chat"); };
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
  const openTask = (taskId: string) => { setFocus({ taskId, at: Date.now() }); go("tasks"); };
  const openNode = (nodeId: string) => { setJump({ node: nodeId }); go("computers"); };
  const [jump, setJump] = useState<MeshJump | null>(null);
  // The map is a detour: its entry button and back button both return to wherever the user came from.
  const beforeMesh = useRef<View>("chat");
  const go = (next: View, settingsSection?: SettingsSection) => {
    if (next === "mesh" && view === "mesh") next = beforeMesh.current;
    else if (next === "mesh") beforeMesh.current = view;
    if (next !== "computers" && next !== "capabilities") setJump(null);
    setView(next);
    setTab("chat");
    setNavOpen(false);
    if (settingsSection) setSection(settingsSection);
  };
  // The Android app's native bar switches pages without reloading, so live notices and calls in this page survive.
  const goRef = useRef(go);
  goRef.current = go;
  useEffect(() => desktop?.onNavigate?.(next => {
    if (next === "local") goRef.current("settings", "nodes");
    else goRef.current(next === "nodes" ? "computers" : next);
  }), []);
  useEffect(() => {
    const open = (event: Event) => {
      const { view: next, section: part } = (event as CustomEvent<{ view?: View; section?: SettingsSection }>).detail ?? {};
      if (next) goRef.current(next, part);
    };
    addEventListener("alter-open", open);
    return () => removeEventListener("alter-open", open);
  }, []);

  const older = (kind: HistoryKind) => {
    const cursor = state.more?.[kind];
    return cursor ? () => guard(async () => {
      const page = await api.history(kind, cursor);
      dispatch({ type: "older", kind, items: page.items, more: page.more } as Action);
    }).catch(() => {}) : undefined;
  };
  const panels = {
    tasks: <TasksPanel tasks={state.tasks} pending={state.pending} leases={state.leases} watches={state.watches ?? []} onOpen={openTask}
      onAnswer={onAnswer} onCancelWatch={id => void guard(() => api.cancelWatch(id)).catch(() => {})} onOlder={older("tasks")} />,
    agenda: state.agenda && <AgendaPanel agenda={state.agenda} schedules={state.schedules ?? []}
      onPause={(id, paused) => void guard(() => api.pauseSchedule(id, paused)).catch(() => {})}
      onDelete={id => void guard(() => api.deleteSchedule(id)).catch(() => {})} />,
    memory: <MemoryPanel view={state.memory}
      onUpdate={(id, patch) => guard(() => api.updateMemory(id, patch))} onDelete={id => guard(() => api.deleteMemory(id))} />,
    ledger: <LedgerPanel ledger={state.ledger} onOpen={openTask} onOlder={older("ledger")} />,
  };
  const tabs: { id: Tab; label: string; icon: typeof ChatCircle; count?: number }[] = [
    { id: "chat", label: t.conversation, icon: ChatCircle },
    { id: "tasks", label: t.tasks, icon: ListChecks, count: waiting || running },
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

  const runningByNode = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const task of state.tasks) if (task.runner && (task.status === "running" || task.status === "queued")) counts[task.runner.node] = (counts[task.runner.node] ?? 0) + 1;
    return counts;
  }, [state.tasks]);
  const nodeNames = useMemo(() => Object.fromEntries((state.nodes ?? []).map(node => [node.id, node.name])), [state.nodes]);
  // The desktop opens this page in a small always-on-top window for an incoming call.
  if (callPopup !== null) return <NoticePopup id={callPopup} notices={notices} nodes={state.nodes ?? []} />;
  return (
    <NodeNames.Provider value={nodeNames}>
    <div className={`app tab-${tab} view-${view}${sideOpen ? "" : " side-closed"}${navOpen ? " nav-open" : ""}`}>
      <NoticeLayer notices={notices} nodes={state.nodes ?? []} />
      <nav className="nav" aria-label="Alter">
        <div className="nav-head">
          <span className="wordmark">Alter</span>
          {status}
        </div>
        <div className="nav-items">
          <NavItem icon={ChatCircle} label={t.shell.chat} active={view === "chat"} onClick={() => go("chat")} />
          <NavItem icon={ListChecks} label={t.tasks} active={view === "tasks"} onClick={() => go("tasks")}
            count={waiting || running || undefined} alert={waiting > 0} />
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

      <div className={`main${view === "mesh" ? " main-mesh" : ""}`}>
        <header className="topbar">
          <button className="icon-btn ghost menu" onClick={() => setNavOpen(true)} aria-label={t.shell.menu}><List /></button>
          <span className="wordmark">Alter</span>
          {status}
          <div className="topbar-actions">
            <button className={`icon-btn ghost mesh-entry${view === "mesh" ? " active" : ""}`} onClick={() => go("mesh")} title={t.mesh.entry} aria-label={t.mesh.entry}>
              <Graph />
            </button>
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
            <span>{t.ext.pendingBanner(awaiting.pending!.manifest.name)}</span>
            <button className="text-btn" onClick={() => go("capabilities")}>{t.ext.review}</button>
          </div>
        )}

        {view === "tasks" && <TasksPage tasks={state.tasks} pending={state.pending} focus={focus} onAnswer={onAnswer} onOpenComputers={() => go("computers")} />}
        {view === "computers" && <ComputersPage liveNodes={state.nodes} onNodesChanged={nodes => dispatch({ type: "nodes", nodes })} gateway={!!user}
          onOpenTasks={() => { try { localStorage.setItem("alter.tasks.tab", "local"); } catch { /* convenience only */ } go("tasks"); }}
          running={runningByNode} openNode={jump?.node || undefined} onOpenLocalSettings={() => go("settings", "nodes")} />}
        {view === "capabilities" && <CapabilitiesPage extPlugins={state.extPlugins} nodes={state.nodes ?? []} onOpenComputers={() => go("computers")} onOpenNode={openNode} openPlugin={jump?.plugin} />}
        {view === "mesh" && <MeshPage liveNodes={state.nodes} extPlugins={state.extPlugins} brain={user?.brain} hub={!!user}
          tasks={state.tasks} timeline={state.timeline} schedules={state.schedules ?? []} watches={state.watches ?? []}
          notifications={notices} onBack={() => go(beforeMesh.current)}
          onJump={next => {
            setJump(next);
            if (next.task) openTask(next.task);
            else if (next.view) go(next.view);
            else if (next.settings) go("settings", next.settings);
            else if (next.node !== undefined) go("computers");
            else { try { localStorage.setItem("alter.capabilities.tab", next.tab ?? "plugins"); } catch { /* convenience only */ } go("capabilities"); }
          }} />}
        {view === "settings" && <SettingsPage section={section} onToggleLocale={onToggleLocale} user={user}
          nodes={state.nodes}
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
            <Chat state={state} onSend={onSend} onStop={onStop} onAnswer={onAnswer} onOpenTask={openTask} onOlder={older("timeline")}
              quote={replyTo?.title} onClearQuote={() => setReplyTo(null)} />
            <aside className="side">
              {patrol && <div className="side-head">{patrol}</div>}
              <nav className="side-tabs" role="tablist">
                {tabs.slice(1).map(({ id, label, count }) => (
                  <button key={id} role="tab" aria-selected={side === id} className={side === id ? "active" : ""}
                    onClick={() => setSide(id as typeof side)}>
                    {label}{count ? <span className={id === "tasks" && waiting ? "badge" : "count"}>{count}</span> : null}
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
                  {count ? <span className={id === "tasks" && waiting ? "badge dot" : "count dot"}>{count}</span> : null}</span>
                <span>{label}</span>
              </button>
            ))}
          </nav>
        )}
      </div>

      {desktop && <Onboarding />}
      {showNotices && <NotificationsSheet items={notices} onClose={() => setShowNotices(false)} onFeedback={onFeedback} onReply={onReply} onOlder={older("notifications")} />}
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
