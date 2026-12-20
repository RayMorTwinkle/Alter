import { CaretRight, Link as LinkIcon } from "@phosphor-icons/react";
import { createContext, useContext, useEffect, useState } from "react";
import { clock, pretty, remaining } from "../format.ts";
import { useT } from "../i18n.tsx";
import { Inline } from "../markdown.tsx";
import { DiffBlock } from "./Ui.tsx";
import { api, peek } from "../api.ts";
import type { ApprovalDecision, CatalogItem, Lease, LedgerEntry, NodeRunner, PermissionRequest, Task, TaskStage, Watch } from "../types.ts";

// Computer names by node id; runners store the id, which can outlive a removed computer.
export const NodeNames = createContext<Record<string, string>>({});

export function RunnerLabel({ runner }: { runner: NodeRunner }) {
  const t = useT();
  const name = useContext(NodeNames)[runner.node] ?? t.nodes.removedComputer;
  return <span title={runner.reason}>{t.nodes.harnessNames[runner.harness] ?? runner.harness} @ {name}</span>;
}

// Stages follow what a task waits for, so the list answers "what needs me" before "what ran".
const firstLine = (text: string) => text.replace(/[#*`>]/g, "").split("\n").find(line => line.trim())?.trim() ?? "";
// Until the Brain sends a headline, briefs open with boilerplate: an exploration timestamp or a "目标：" label.
export function taskTitle(task: Task) {
  if (task.headline) return task.headline;
  const line = firstLine(task.brief);
  return /^巡检探索 /.test(line) ? "巡检探索" : line.replace(/^(?:目标|目標)[：:]\s*/, "");
}

export function stageOf(task: Task): TaskStage {
  if (task.stage) return task.stage;
  if (task.pending.some(p => p.audience === "user")) return "needs-you";
  if (task.status === "failed") return "failed";
  if (task.status === "interrupted") return "stopped";
  if (task.status === "queued") return "queued";
  if (task.status === "running") return "running";
  return "done";
}

export function StageChip({ stage }: { stage: TaskStage }) {
  const t = useT().sessions;
  return <span className={`chip stage-${stage}`}>{stage === "running" && <i className="live-dot" />}{t.stages[stage]}</span>;
}

function Watches({ items, onCancel }: { items: Watch[]; onCancel: (id: string) => void }) {
  const t = useT().watches;
  const recent = items.filter(w => w.status === "running" || Date.now() - w.until < 86_400_000)
    .sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.createdAt - a.createdAt);
  if (!recent.length) return null;
  return (
    <section className="watches">
      <h3>{t.title}</h3>
      <ul className="rows">
        {recent.map(w => (
          <li key={w.id} className={`watch-item ${w.status}`}>
            <div className="row-main">
              <div className="row-title">{w.brief}</div>
              <div className="row-meta">
                <span className="chip">{t.status[w.status]}</span>
                <span>{w.where.channel === "mail" ? t.mail : w.where.channel === "feishu" ? t.feishu : w.where.channel}
                  {w.where.chatId ? ` · ${t.chat(w.where.chatId)}` : w.where.contact ? ` · ${t.contact(w.where.contact)}` : ""}</span>
                {w.keywords.length > 0 && <span>{t.keywords(w.keywords.join("、"))}</span>}
                <span>{w.status === "running" ? t.until(clock(w.until)) : t.ended(clock(w.until))}</span>
                <span>{t.wakes(w.wakes)}</span>
              </div>
              {w.pollError && <div className="watch-error">{w.pollError}</div>}
            </div>
            {w.status === "running" && (
              <button className="text-btn" onClick={() => { if (confirm(t.confirmCancel)) onCancel(w.id); }}>{t.cancel}</button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

// Lists arrive with only their recent window; older pages load on request.
export function LoadOlder({ onLoad }: { onLoad?: () => Promise<void> }) {
  const t = useT().shell;
  const [busy, setBusy] = useState(false);
  if (!onLoad) return null;
  return (
    <button className="text-btn load-older" disabled={busy}
      onClick={() => { setBusy(true); void onLoad().finally(() => setBusy(false)); }}>{t.loadOlder}</button>
  );
}

// A failure keeps its red chip but sorts by age; old failures would otherwise sit above today's work forever.
const panelRank: Record<TaskStage, number> = { "needs-you": 0, running: 1, queued: 2, failed: 3, done: 3, stopped: 3 };

// Leases carry the capability id; node plugins have hashed ids, so show the catalog name and where it runs.
function useLeaseNames(active: boolean) {
  const [catalog, setCatalog] = useState<CatalogItem[]>(() => peek<CatalogItem[]>("/api/catalog") ?? []);
  useEffect(() => { if (active) api.catalog().then(setCatalog, () => {}); }, [active]);
  return (id: string) => {
    const item = catalog.find(entry => entry.id === id);
    if (!item) return id;
    return item.placement?.type === "node" && item.placement.nodeName ? `${item.name} @ ${item.placement.nodeName}` : item.name;
  };
}

export function TasksPanel({ tasks, pending, leases, watches, onOpen, onAnswer, onCancelWatch, onOlder }: {
  tasks: Task[]; pending: PermissionRequest[]; leases: Lease[]; watches: Watch[]; onOpen: (taskId: string) => void;
  onAnswer: (id: string, decision: ApprovalDecision, note?: string) => Promise<void>; onCancelWatch: (id: string) => void;
  onOlder?: () => Promise<void>;
}) {
  const t = useT();
  const leaseName = useLeaseNames(leases.length > 0);
  // Approvals live with the tasks that raised them; what waits on you leads, then running work, then the rest by age.
  const asks = pending.filter(request => request.audience === "user");
  const ordered = [...tasks].sort((a, b) => panelRank[stageOf(a)] - panelRank[stageOf(b)] || b.createdAt - a.createdAt);
  return (
    <div className="panel-body">
      {leases.length > 0 && (
        <div className="leases">
          {leases.map(lease => (
            <span key={lease.capability} className="chip">
              {t.leased} · {leaseName(lease.capability)} · {t.idleTurns(lease.idleTurns, lease.window)}
            </span>
          ))}
        </div>
      )}
      {asks.length > 0 && (
        <section className="panel-asks">
          <h3>{t.sessions.waitingOnYou}<small>{asks.length}</small></h3>
          {asks.map(request => <ApprovalCard key={request.id} request={request} onAnswer={onAnswer} />)}
        </section>
      )}
      <Watches items={watches} onCancel={onCancelWatch} />
      {ordered.length === 0 && <p className="empty">{t.emptyTasks}</p>}
      <ul className="rows">
        {ordered.map(task => (
          <li key={task.taskId}>
            <button className="row" onClick={() => onOpen(task.taskId)}>
              <div className="row-main">
                <div className="row-title"><Inline text={taskTitle(task)} /></div>
                <div className="row-meta">
                  <StageChip stage={stageOf(task)} />
                  {task.runner && <RunnerLabel runner={task.runner} />}
                  <time>{clock(task.createdAt)}</time>
                </div>
              </div>
              <CaretRight className="row-caret" />
            </button>
          </li>
        ))}
      </ul>
      <LoadOlder onLoad={onOlder} />
    </div>
  );
}

export function ApprovalCard({ request, onAnswer, inline = false }: {
  request: PermissionRequest; onAnswer: (id: string, decision: ApprovalDecision, note?: string) => Promise<void>; inline?: boolean;
}) {
  const t = useT();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const mine = request.audience === "user";
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const left = remaining(request.expiresAt - now);
  const statement = request.statement ?? [];
  const fallback = request.defaultAt && request.defaultAt > now && !request.deferred ? remaining(request.defaultAt - now) : undefined;

  async function answer(decision: ApprovalDecision) {
    setBusy(true);
    try {
      await onAnswer(request.id, decision, note.trim() || undefined);
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className={`approval ${inline ? "inline" : ""} ${mine ? "mine" : ""}`}>
      <header>
        <span className="approval-tool">{request.title ? <code>{request.title}</code> : <>{request.capability} · <code>{request.tool}</code></>}</span>
        <span className={mine ? "badge" : "chip"}>{mine ? t.needsYou : t.handledByMain}</span>
      </header>
      <dl>
        {/* A config edit's diff says what it does, and a titled card already names it; the generic reason only adds noise. */}
        {!request.preview && request.reason !== request.title && <>
          <dt>{t.reason}</dt>
          <dd>{request.reason}</dd>
        </>}
        {request.preview?.kind === "settings" ? <>
          <dt>{t.settingsChange}</dt>
          <dd><DiffBlock diff={request.preview.diff} label={request.preview.path} /><small className="setting-hint">{t.settingsChangeHint(request.preview.path)}</small></dd>
        </> : request.commandLine ? <>
          <dt>{t.commandLine}</dt>
          <dd><pre>{request.commandLine}</pre></dd>
        </> : <>
          <dt>{t.arguments}</dt>
          <dd><pre>{pretty(request.arguments)}</pre></dd>
        </>}
        {statement.length > 0 && <>
          <dt>{t.statement}</dt>
          <dd>
            <ul className="statement">
              {statement.map((item, i) => (
                <li key={i} className={item.isNew ? "new" : ""}>
                  <code>{item.tool}</code> · {item.target}<span>{item.purpose}</span>
                  {item.isNew && <em>{t.statementNew}</em>}
                </li>
              ))}
            </ul>
          </dd>
        </>}
      </dl>
      {mine && (
        <div className="approval-actions">
          <input value={note} onChange={event => setNote(event.target.value)} placeholder={t.notePlaceholder} />
          <div className="approval-buttons">
            <button className="btn" disabled={busy} onClick={() => void answer("deny")}>{t.decisions.deny}</button>
            {/* Cards that name their choices (the shell usage card) offer exactly those; once stays the primary action. */}
            {request.choices ? <>
              {request.choices.includes("always") && <button className="btn quiet" disabled={busy} onClick={() => void answer("always")}>{t.decisions.alwaysBash}</button>}
              {request.choices.includes("window") && <button className="btn quiet" disabled={busy} onClick={() => void answer("window")}>{t.decisions.window}</button>}
            </> : !request.onceOnly && <>
              <button className="btn quiet" disabled={busy} onClick={() => void answer("always")}>{t.decisions.always(request.capability)}</button>
              <button className="btn quiet" disabled={busy} onClick={() => void answer("capability")}>{t.decisions.capability(request.capability)}</button>
            </>}
            <button className="btn primary" disabled={busy} onClick={() => void answer("once")}>{request.onceOnly ? t.decisions.applyChange : t.decisions.once}</button>
          </div>
          <span className="approval-expiry">
            {request.deferred ? t.deferred : fallback ? t.defaultIn(fallback.n, fallback.unit) : t.expiresIn(left.n, left.unit)}
          </span>
        </div>
      )}
    </article>
  );
}

export function LedgerPanel({ ledger, onOpen, onOlder }: { ledger: LedgerEntry[]; onOpen: (taskId: string) => void; onOlder?: () => Promise<void> }) {
  const t = useT();
  const ordered = [...ledger].sort((a, b) => b.at - a.at);
  return (
    <div className="panel-body">
      {ordered.length === 0 && <p className="empty">{t.emptyLedger}</p>}
      <ul className="rows">
        {ordered.map(entry => (
          <li key={`${entry.taskId}-${entry.at}`}>
            <button className="row" onClick={() => onOpen(entry.taskId)}>
              <div className="row-main">
                <div className="row-title"><Inline text={entry.summary} /></div>
                {entry.refs.length > 0 && (
                  <div className="refs">
                    {entry.refs.map((ref, i) => (
                      <span key={i} className="chip"><LinkIcon /> {ref.kind}: {ref.ref}</span>
                    ))}
                  </div>
                )}
                <div className="row-meta"><code>{entry.taskId}</code><time>{clock(entry.at)}</time></div>
              </div>
              <CaretRight className="row-caret" />
            </button>
          </li>
        ))}
      </ul>
      <LoadOlder onLoad={onOlder} />
    </div>
  );
}
