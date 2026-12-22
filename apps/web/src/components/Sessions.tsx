import { ArrowClockwise, ArrowLeft, CaretDown, CaretRight, ChatsCircle, MagnifyingGlass, Wrench } from "@phosphor-icons/react";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, peek } from "../api.ts";
import { clock, pretty, toolName } from "../format.ts";
import { useT } from "../i18n.tsx";
import { desktop, desktopError } from "../desktop.ts";
import { Markdown } from "../markdown.tsx";
import type { ApprovalDecision, PermissionRequest, SessionSummary, SessionsOverview, Task, TaskStage, TranscriptItem } from "../types.ts";
import { Composer } from "./Chat.tsx";
import { ApprovalCard, NodeNames, StageChip, stageOf, taskTitle } from "./Panels.tsx";

export type SessionFocus = { key?: string; taskId?: string; at: number };

const stageRank: Record<TaskStage, number> = { "needs-you": 0, failed: 3, running: 1, queued: 2, done: 4, stopped: 4 };
const active = (stage?: TaskStage) => stage === "needs-you" || stage === "running" || stage === "queued";

// Matches the Brain's session keys: the native id is base64url so any harness id survives the URL.
const base64url = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export type TaskSource = "plugin" | "heartbeat" | "scheduled" | "user";
const sourceOf = (task: Task): TaskSource => task.source ?? (task.heartbeatAt !== undefined ? "heartbeat" : task.triggerSource === "scheduled" ? "scheduled" : "user");

function taskSummary(task: Task): SessionSummary {
  const native = task.runner && task.nativeSessionId;
  return {
    key: native ? `native:${task.runner!.node}:${task.runner!.harness}:${base64url(task.nativeSessionId!)}` : `task:${task.taskId}`,
    node: task.runner?.node ?? null, harness: task.runner?.harness ?? "brain", sessionId: task.nativeSessionId,
    title: taskTitle(task), cwd: task.cwd, updatedAt: task.endedAt ?? task.createdAt, taskId: task.taskId, stage: stageOf(task),
    pending: task.pending.filter(p => p.audience === "user").length, source: sourceOf(task),
  };
}

type Tab = "alter" | "local";
type Period = "today" | "yesterday" | "week" | "earlier";
function periodOf(at: number, now = new Date()): Period {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (at >= day) return "today";
  if (at >= day - 86_400_000) return "yesterday";
  if (at >= day - 6 * 86_400_000) return "week";
  return "earlier";
}
const periods: Period[] = ["today", "yesterday", "week", "earlier"];

function readTab(): Tab {
  try { return localStorage.getItem("alter.tasks.tab") === "local" ? "local" : "alter"; } catch { return "alter"; }
}

export function TasksPage({ tasks, pending, focus, onAnswer, onOpenComputers }: {
  tasks: Task[]; pending: PermissionRequest[]; focus: SessionFocus | null;
  onAnswer: (id: string, decision: ApprovalDecision, note?: string) => Promise<void>; onOpenComputers?: () => void;
}) {
  const t = useT();
  const s = t.sessions;
  const names = useContext(NodeNames);
  const [overview, setOverview] = useState<SessionsOverview | null>(() => peek<SessionsOverview>("/api/sessions") ?? null);
  const [unavailable, setUnavailable] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [wanted, setWanted] = useState<string | null>(null);
  const [tab, setTabState] = useState<Tab>(readTab);
  const [query, setQuery] = useState("");
  const setTab = (next: Tab) => {
    setTabState(next);
    try { localStorage.setItem("alter.tasks.tab", next); } catch { /* The tab is only a convenience. */ }
  };

  const load = (refresh = false) => {
    setRefreshing(refresh);
    return api.sessions(refresh).then(next => { setOverview(next); setUnavailable(false); },
      () => setUnavailable(true)).finally(() => setRefreshing(false));
  };
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 20_000);
    return () => clearInterval(timer);
  }, []);

  // Alter's own tasks come from the live list, which is fresher than the cached overview; the overview adds older ones.
  // Everything else in the overview is a session the user started on a computer.
  const { alterTasks, computers } = useMemo(() => {
    const live = new Map(tasks.map(task => [task.taskId, task]));
    const byTask = new Map<string, SessionSummary>(tasks.map(task => [task.taskId, taskSummary(task)]));
    const computers = (overview?.computers ?? []).map(computer => ({
      ...computer,
      // The Brain falls back to the bare id for a computer that was removed.
      name: computer.node ? names[computer.node] ?? (computer.name === computer.node ? t.nodes.removedComputer : computer.name) : computer.name,
      harnesses: computer.harnesses.map(h => ({ ...h, sessions: h.sessions.filter(session => {
        if (!session.taskId || session.managed === false) return true;
        const task = live.get(session.taskId);
        // The overview knows the native session key and cwd; the live task knows the stage and title.
        byTask.set(session.taskId, task ? { ...session, ...taskSummary(task), key: session.key, cwd: session.cwd ?? task.cwd }
          : { ...session, title: session.headline ?? session.title });
        return false;
      }) })),
    }))
      // Agents that are not installed and computers with nothing to show only add noise.
      .map(c => ({ ...c, harnesses: c.harnesses.filter(h => h.sessions.length > 0 || (h.available && h.error)) }))
      .filter(c => c.harnesses.length > 0);
    return { alterTasks: [...byTask.values()].sort((a, b) => b.updatedAt - a.updatedAt), computers };
  }, [overview, tasks, names]);

  const harnessName = (h: string) => h === "brain" ? s.brainTasks : t.nodes.harnessNames[h] ?? h;
  const computerName = (node: string | null) => node ? names[node] ?? t.nodes.removedComputer : "Brain";
  const place = (x: SessionSummary) => `${harnessName(x.harness)} @ ${computerName(x.node)}`;
  // Brain-only tasks have no place worth naming; coding tasks say which agent on which computer.
  const taskMeta = (x: SessionSummary) => [x.source && s.sources[x.source], x.harness === "brain" ? undefined : place(x)].filter(Boolean).join(" · ");

  const needle = query.trim().toLowerCase();
  const briefs = useMemo(() => new Map(tasks.map(task => [task.taskId, task.brief.toLowerCase()])), [tasks]);
  const matches = (x: SessionSummary) => !needle || [x.title, x.cwd, x.taskId && briefs.get(x.taskId), place(x)]
    .some(text => text?.toLowerCase().includes(needle));

  const shownTasks = alterTasks.filter(matches);
  const current = shownTasks.filter(x => active(x.stage)).sort((a, b) => stageRank[a.stage!] - stageRank[b.stage!] || b.updatedAt - a.updatedAt);
  const now = new Date();
  const byPeriod = periods.map(period => ({ period, items: shownTasks.filter(x => !active(x.stage) && periodOf(x.updatedAt, now) === period) }))
    .filter(group => group.items.length > 0);
  const shownComputers = computers.map(c => ({ ...c, harnesses: c.harnesses.map(h => ({ ...h, sessions: h.sessions.filter(matches) }))
    .filter(h => h.sessions.length > 0 || (!needle && h.error)) })).filter(c => c.harnesses.length > 0);
  const all = [...alterTasks, ...computers.flatMap(c => c.harnesses.flatMap(h => h.sessions))];

  // Opening a task from elsewhere names its task id; the overview may not list it yet, so retry as data arrives.
  useEffect(() => { if (focus) setWanted(focus.key ?? `task:${focus.taskId}`); }, [focus]);
  useEffect(() => {
    if (!wanted) return;
    const id = wanted.startsWith("task:") ? wanted.slice(5) : undefined;
    const hit = all.find(x => x.key === wanted || (id && x.taskId === id));
    if (hit || id) {
      setSelected(hit?.key ?? wanted);
      setWanted(null);
      if (hit?.taskId || id) setTab("alter");
    }
  }, [wanted, all]);
  const session = all.find(x => x.key === selected) ??
    (selected?.startsWith("task:") ? (() => {
      const task = tasks.find(x => x.taskId === selected.slice(5));
      return task && taskSummary(task);
    })() : undefined);

  return (
    <section className={`sessions-page${session ? " has-session" : ""}`}>
      <aside className="session-list">
        <header className="session-list-head">
          <h1>{t.tasks}</h1>
          <button className="icon-btn ghost" onClick={() => void load(true)} disabled={refreshing} title={s.refresh} aria-label={s.refresh}>
            <ArrowClockwise className={refreshing ? "spin" : ""} />
          </button>
        </header>
        <div className="session-tools">
          <div className="seg" role="tablist">
            <button role="tab" aria-selected={tab === "alter"} className={tab === "alter" ? "active" : ""} onClick={() => setTab("alter")}>
              {s.tabs.alter}{current.length > 0 && <small>{current.length}</small>}
            </button>
            <button role="tab" aria-selected={tab === "local"} className={tab === "local" ? "active" : ""} onClick={() => setTab("local")}>
              {s.tabs.local}
            </button>
          </div>
          <label className="session-search">
            <MagnifyingGlass />
            <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder={s.search} aria-label={s.search} />
          </label>
        </div>
        <div className="session-list-body">
          {unavailable && !overview && <p className="session-note">{s.olderBrain}</p>}
          {tab === "alter" ? <>
            {current.length > 0 && (
              <section className="session-group">
                <h2>{s.current}<small>{current.length}</small></h2>
                <ul>{current.map(x => <SessionRow key={x.key} session={x} meta={taskMeta(x)} selected={x.key === selected} onSelect={setSelected} />)}</ul>
              </section>
            )}
            {byPeriod.map(({ period, items }) => (
              <PeriodGroup key={period} title={s.periods[period]} sessions={items} meta={taskMeta}
                selected={selected} onSelect={setSelected} />
            ))}
            {!shownTasks.length && <p className="session-note">{needle ? s.noMatch : s.emptyTasks}</p>}
          </> : <>
            {shownComputers.map(computer => (
              <NodeGroup key={computer.node ?? "brain"} id={computer.node ?? "brain"} name={computer.name} online={computer.online}
                count={computer.harnesses.reduce((n, h) => n + h.sessions.length, 0)} forceOpen={!!needle}>
                {computer.harnesses.map(h => (
                  <HarnessGroup key={h.harness} name={harnessName(h.harness)} error={h.error}
                    sessions={h.sessions} selected={selected} onSelect={setSelected} />
                ))}
              </NodeGroup>
            ))}
            {!shownComputers.length && overview && <p className="session-note">{needle ? s.noMatch : s.empty}</p>}
          </>}
        </div>
      </aside>
      <div className="session-pane">
        {session
          ? <SessionView key={session.key} session={session} place={place(session)} unavailable={unavailable}
              task={session.taskId ? tasks.find(x => x.taskId === session.taskId) : undefined}
              pending={pending.filter(p => p.taskId === session.taskId && p.audience === "user")}
              onAnswer={onAnswer} onBack={() => setSelected(null)} onSent={() => void load()} onOpenComputers={onOpenComputers} />
          : <div className="session-placeholder"><ChatsCircle /><p>{s.pick}</p></div>}
      </div>
    </section>
  );
}

// Older days fold behind a count so today's work stays in view.
function PeriodGroup({ title, sessions, meta, selected, onSelect }: {
  title: string; sessions: SessionSummary[]; meta: (x: SessionSummary) => string; selected: string | null; onSelect: (key: string) => void;
}) {
  const s = useT().sessions;
  const [all, setAll] = useState(false);
  const shown = all ? sessions : sessions.slice(0, 8);
  return (
    <section className="session-group">
      <h2>{title}<small>{sessions.length}</small></h2>
      <ul>{shown.map(x => <SessionRow key={x.key} session={x} meta={meta(x)} selected={x.key === selected} onSelect={onSelect} />)}</ul>
      {sessions.length > shown.length && <button className="text-btn more" onClick={() => setAll(true)}>{s.more(sessions.length - shown.length)}</button>}
    </section>
  );
}

// One node's sessions fold as a whole; the choice is remembered per node, and a search opens every node.
function NodeGroup({ id, name, online, count, forceOpen, children }: {
  id: string; name: string; online: boolean; count: number; forceOpen: boolean; children: ReactNode;
}) {
  const t = useT();
  const key = `alter.tasks.folded.${id}`;
  const [folded, setFolded] = useState(() => { try { return localStorage.getItem(key) === "1"; } catch { return false; } });
  const toggle = () => setFolded(was => {
    try { localStorage.setItem(key, was ? "0" : "1"); } catch { /* convenience only */ }
    return !was;
  });
  const open = forceOpen || !folded;
  return (
    <section className="session-group node-group">
      <button className="node-head" onClick={toggle} aria-expanded={open}>
        {open ? <CaretDown /> : <CaretRight />}
        <i className={`list-dot${online ? "" : " off"}`} /><span>{name}</span>
        {!online && <em>{t.nodes.offline}</em>}<small>{count}</small>
      </button>
      {open && children}
    </section>
  );
}

function HarnessGroup({ name, error, sessions, selected, onSelect }: {
  name: string; error?: string; sessions: SessionSummary[]; selected: string | null; onSelect: (key: string) => void;
}) {
  const s = useT().sessions;
  const [open, setOpen] = useState(true);
  const [all, setAll] = useState(false);
  const shown = all ? sessions : sessions.slice(0, 5);
  return (
    <div className="harness-group">
      <button className="harness-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? <CaretDown /> : <CaretRight />}<span>{name}</span><small>{error ? s.unreadable : sessions.length}</small>
      </button>
      {open && <>
        {error && <p className="session-note alert">{error}</p>}
        <ul>{shown.map(x => <SessionRow key={x.key} session={x} selected={x.key === selected} onSelect={onSelect} />)}</ul>
        {sessions.length > shown.length && <button className="text-btn more" onClick={() => setAll(true)}>{s.more(sessions.length - shown.length)}</button>}
      </>}
    </div>
  );
}

function SessionRow({ session, meta, selected, onSelect }: {
  session: SessionSummary; meta?: string; selected: boolean; onSelect: (key: string) => void;
}) {
  const s = useT().sessions;
  const stage = session.stage;
  // Brain tasks run in generated workspaces whose names only repeat the title.
  const folder = session.harness === "brain" ? undefined : session.cwd?.split(/[\\/]/).filter(Boolean).pop();
  return (
    <li>
      <button className={`session-row${selected ? " selected" : ""}`} onClick={() => onSelect(session.key)} aria-current={selected || undefined}>
        <i className={`session-dot stage-${stage ?? "native"}`} />
        <span className="session-title">{session.title || s.untitled}</span>
        <span className="session-meta">
          {stage && stage !== "done" && <b className={`stage-text stage-${stage}`}>{s.stages[stage]}</b>}
          <span className="session-place">{meta ?? folder}</span>
          <time>{clock(session.updatedAt)}</time>
        </span>
      </button>
    </li>
  );
}

type Shown = { kind: "item"; item: TranscriptItem } | { kind: "tools"; items: TranscriptItem[] };
// A run of tool calls reads as one line; failures stay open so they cannot hide inside the fold.
function fold(items: TranscriptItem[]): Shown[] {
  const out: Shown[] = [];
  for (const item of items) {
    const tool = item.kind === "tool_call" || item.kind === "tool_result";
    const last = out[out.length - 1];
    // Some harnesses store a streamed reply as many fragments; consecutive ones read as one message.
    if ((item.kind === "assistant" || item.kind === "thinking") && last?.kind === "item" && last.item.kind === item.kind) {
      last.item = { ...last.item, text: last.item.text + item.text };
      continue;
    }
    if (tool && last?.kind === "tools") last.items.push(item);
    else out.push(tool ? { kind: "tools", items: [item] } : { kind: "item", item });
  }
  return out;
}

// A session outside the allowed folders is read-only; on this Mac its folder can be allowed in place.
function OutsideRoots({ session, onAllowed, onOpenComputers, onTakeover }: { session: SessionSummary; onAllowed: () => void; onOpenComputers?: () => void; onTakeover?: () => Promise<void> }) {
  const s = useT().sessions;
  const names = useContext(NodeNames);
  const [local, setLocal] = useState<{ roots: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!desktop?.node.setRoots || !session.node) return;
    desktop.node.status().then(status => { if (status.name === names[session.node!]) setLocal({ roots: status.roots }); }, () => {});
  }, [session.node]);
  async function allow() {
    if (!local || !session.cwd) return;
    setBusy(true);
    setError("");
    try { await desktop!.node.setRoots!([...local.roots, session.cwd]); onAllowed(); }
    catch (err) { setError(desktopError(err)); }
    finally { setBusy(false); }
  }
  return (
    <div className="session-note session-readonly outside-roots">
      <p>{s.outsideRoots(session.cwd ?? "")}</p>
      <div className="form-actions">
        {onTakeover && <button className="btn primary" disabled={busy} title={s.takeoverHint}
          onClick={() => { setBusy(true); setError(""); onTakeover().then(onAllowed, err => setError((err as Error).message)).finally(() => setBusy(false)); }}>{s.takeover}</button>}
        {local && session.cwd && <button className={`btn${onTakeover ? " quiet" : " primary"}`} disabled={busy} onClick={() => void allow()}>{busy ? s.allowing : s.allowFolder}</button>}
        {onOpenComputers && <button className="btn quiet" onClick={onOpenComputers}>{s.manageFolders}</button>}
      </div>
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}

function SessionView({ session, place, task, pending, unavailable, onAnswer, onBack, onSent, onOpenComputers }: {
  session: SessionSummary; place: string; task?: Task; pending: PermissionRequest[]; unavailable: boolean;
  onAnswer: (id: string, decision: ApprovalDecision, note?: string) => Promise<void>; onBack: () => void; onSent: () => void; onOpenComputers?: () => void;
}) {
  const [allowed, setAllowed] = useState(false);
  const [managed, setManaged] = useState(session.managed);
  const [switching, setSwitching] = useState(false);
  useEffect(() => setManaged(session.managed), [session.key, session.managed]);
  const t = useT();
  const s = t.sessions;
  const [items, setItems] = useState<TranscriptItem[] | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [sentAt, setSentAt] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const status = task?.status;

  async function read(since?: number) {
    // Before the Brain has the sessions API, Alter tasks still read through their own transcript.
    if ((unavailable || session.key.startsWith("task:")) && session.taskId) {
      const result = await api.transcript(session.taskId);
      return { items: result.items, running: status === "running" || status === "queued", replace: true };
    }
    const result = await api.sessionTranscript(session.key, since);
    return { ...result, replace: since === undefined };
  }
  useEffect(() => {
    let live = true;
    read().then(result => { if (live) { setItems(result.items); setRunning(result.running); } },
      err => live && setError(String(err.message ?? err)));
    return () => { live = false; };
  }, [session.key, status]);
  // Running sessions and the minute after you write are polled for new lines.
  useEffect(() => {
    if (!running && Date.now() - sentAt > 60_000) return;
    const timer = setInterval(() => {
      const since = items?.length ? items[items.length - 1]!.at : undefined;
      read(since).then(result => {
        setRunning(result.running);
        setItems(old => result.replace || !old ? result.items : [...old, ...result.items.filter(x => x.at > (since ?? 0))]);
      }, () => {});
    }, 3000);
    return () => clearInterval(timer);
  }, [running, sentAt, items]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [items, pending.length]);

  async function send(text: string) {
    setError("");
    pinned.current = true;
    setItems(old => [...old ?? [], { kind: "user", text, at: Date.now() }]);
    try {
      if (session.key.startsWith("task:") && session.taskId) await api.sendToTask(session.taskId, text);
      else await api.sendToSession(session.key, text);
      setSentAt(Date.now());
      onSent();
    } catch (err) { setError((err as Error).message); }
  }

  // Native sessions can be handed to Alter or taken back; Alter's own tasks always report to it.
  const native = session.harness !== "brain" && !!session.sessionId;
  async function switchManaged(next: boolean) {
    setSwitching(true);
    setError("");
    try { await api.setSessionManaged(session.key, next); setManaged(next); onSent(); }
    catch (err) { setError((err as Error).message); throw err; }
    finally { setSwitching(false); }
  }

  const stage = session.stage;
  return (
    <div className="session-view">
      <header className="session-head">
        <button className="icon-btn ghost session-back" onClick={onBack} aria-label={t.shell.back}><ArrowLeft /></button>
        <div className="session-head-main">
          <h2>{session.title || s.untitled}</h2>
          <p>{stage && <StageChip stage={stage} />}{native && managed && <span className="tag">{s.managedTag}</span>}<span>{place}</span>{session.cwd && <code>{session.cwd}</code>}</p>
        </div>
        {native && !unavailable && managed !== undefined && (session.inRoots !== false || managed) && (
          <button className={`btn${managed ? " quiet" : ""}`} disabled={switching} title={managed ? s.releaseHint : s.takeoverHint}
            onClick={() => { if (!managed || confirm(s.releaseConfirm)) void switchManaged(!managed).catch(() => {}); }}>
            {managed ? s.release : s.takeover}
          </button>
        )}
      </header>
      <div className="session-scroll" ref={scroller} onScroll={event => {
        const el = event.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}>
        <div className="session-inner">
          {!items && !error && <p className="empty">{t.loading}</p>}
          {items?.length === 0 && <p className="empty">{s.noMessages}</p>}
          {items && fold(items).map((shown, i) => shown.kind === "tools"
            ? <ToolFold key={i} items={shown.items} />
            : <Line key={i} item={shown.item} />)}
          {task?.failure && <p className="form-error">{task.failure}</p>}
          {pending.map(request => <ApprovalCard key={request.id} request={request} onAnswer={onAnswer} inline />)}
          {running && <div className="typing" aria-label={s.working}><i /><i /><i /></div>}
        </div>
      </div>
      {error && <p className="form-error session-error">{error}</p>}
      {unavailable ? <p className="session-note session-readonly">{s.readOnly}</p>
        : session.inRoots === false && !allowed ? <OutsideRoots session={session} onOpenComputers={onOpenComputers} onAllowed={() => { setAllowed(true); onSent(); }}
            onTakeover={native && managed === false ? () => switchManaged(true) : undefined} />
        : <Composer busy={false} attach={false} placeholder={running ? s.steerPlaceholder : s.continuePlaceholder}
            onSend={text => send(text)} onStop={() => {}} />}
    </div>
  );
}

function Line({ item }: { item: TranscriptItem }) {
  const s = useT().sessions;
  switch (item.kind) {
    case "user": return <article className="msg user"><Markdown text={item.text} /><time>{clock(item.at)}</time></article>;
    case "assistant": return <article className="msg assistant"><Markdown text={item.text} /><time>{clock(item.at)}</time></article>;
    case "thinking": return (
      <details className="thinking">
        <summary><span className="process-label">{s.thinking}</span> {item.text.split("\n")[0]}</summary>
        <Markdown text={item.text} />
      </details>
    );
    case "status": return <p className="chat-note">{item.text} <time>{clock(item.at)}</time></p>;
    default: return null;
  }
}

function ToolFold({ items }: { items: TranscriptItem[] }) {
  const s = useT().sessions;
  const failed = items.some(x => x.kind === "tool_result" && x.isError);
  const [open, setOpen] = useState(failed);
  const calls = items.filter(x => x.kind === "tool_call") as Extract<TranscriptItem, { kind: "tool_call" }>[];
  const names = [...new Set(calls.map(x => toolName(x.tool)))];
  return (
    <div className={`tool-fold${failed ? " failed" : ""}`}>
      <button className="tool-fold-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Wrench /><span>{s.usedTools(calls.length || items.length)}</span>
        <small>{names.slice(0, 4).join("、")}{names.length > 4 ? "…" : ""}</small>
        {failed && <b>{s.toolFailed}</b>}
        {open ? <CaretDown /> : <CaretRight />}
      </button>
      {open && (
        <ol className="transcript">
          {items.map((x, i) => x.kind === "tool_call"
            ? <li key={i} className="tr tr-call"><details><summary>{s.call} <code>{x.tool}</code></summary><pre>{pretty(x.arguments)}</pre></details></li>
            : x.kind === "tool_result"
              ? <li key={i} className={`tr tr-result ${x.isError ? "error" : ""}`}><details open={x.isError}><summary>{s.result} <code>{x.tool}</code></summary><pre>{x.text}</pre></details></li>
              : null)}
        </ol>
      )}
    </div>
  );
}
