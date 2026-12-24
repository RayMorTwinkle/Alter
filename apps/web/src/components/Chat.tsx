import { ArrowBendUpLeft, ArrowUp, CaretDown, CaretRight, CheckCircle, DownloadSimple, File as FileIcon, HandPalm, ListChecks, Paperclip, Stop, WarningCircle, Wrench, X } from "@phosphor-icons/react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { clock, pretty, toolName } from "../format.ts";
import { useT } from "../i18n.tsx";
import { Markdown } from "../markdown.tsx";
import type { State } from "../store.ts";
import type { ApprovalDecision, Attachment, PermissionRequest, Task, TimelineItem } from "../types.ts";
import { ApprovalCard, LoadOlder, RunnerLabel, StageChip, stageOf } from "./Panels.tsx";

type Props = {
  state: State;
  onSend: (text: string, file?: File) => Promise<void>;
  onStop: () => void;
  onAnswer: (id: string, decision: ApprovalDecision, note?: string) => Promise<void>;
  onOpenTask: (taskId: string) => void;
  onOlder?: () => Promise<void>;
  quote?: string;
  onClearQuote?: () => void;
};

export function Chat({ state, onSend, onStop, onAnswer, onOpenTask, onOlder, quote, onClearQuote }: Props) {
  const t = useT();
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  // Height before older messages were prepended, so the reader stays on the same message.
  const before = useRef<number | null>(null);

  // Follow new output only while the reader is already at the bottom.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && before.current !== null) {
      el.scrollTop += el.scrollHeight - before.current;
      before.current = null;
    } else if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [state.timeline, state.draft, state.pending]);
  const loadOlder = onOlder && (async () => {
    before.current = scroller.current?.scrollHeight ?? null;
    await onOlder();
  });

  const empty = state.timeline.length === 0 && !state.draft;
  return (
    <section className="chat" aria-label={t.conversation}>
      <div className="chat-scroll" ref={scroller}
        onScroll={event => {
          const el = event.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}>
        <div className="chat-inner">
          <LoadOlder onLoad={loadOlder} />
          {empty && <p className="empty chat-empty">{t.emptyConversation}</p>}
          {blocks(state.timeline).map(block => block.length > 1
            ? <ToolRun key={block[0]!.id} items={block} onOpenTask={onOpenTask} />
            : <Item key={block[0]!.id} item={block[0]!} tasks={state.tasks} pending={state.pending} onAnswer={onAnswer} onOpenTask={onOpenTask} />)}
          {state.draft && (
            <article className="draft streaming">
              <Markdown text={state.draft.text} />
              <span className="caret" aria-hidden />
            </article>
          )}
          {state.busy && !state.draft && <div className="typing" aria-label={t.thinking}><i /><i /><i /></div>}
        </div>
      </div>
      <Composer busy={state.busy} onSend={onSend} onStop={onStop} quote={quote} onClearQuote={onClearQuote} />
    </section>
  );
}

export function formatArgs(raw?: string) {
  if (!raw || raw === "{}") return "";
  try { return pretty(JSON.parse(raw)); } catch { return raw; }
}

export function ToolCall({ item, onOpenTask }: { item: TimelineItem; onOpenTask: Props["onOpenTask"] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const hasArgs = Boolean(item.args && item.args !== "{}");
  return (
    <div className={`tool-call-block ${item.isError ? "failed" : ""}`}>
      <p className={`tool-call ${item.isError ? "failed" : ""}`}>
        <Wrench /> <code>{toolName(item.tool!)}</code>
        {hasArgs && <span className="tool-args">{item.args}</span>}
        {item.isError && <span className="tool-error">{t.steps.failed}</span>}
        {hasArgs && (
          <button className="text-btn tool-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
            {open ? t.toolCallDetail.hideArgs : t.toolCallDetail.showArgs}
          </button>
        )}
        {item.taskId && <button className="link" onClick={() => onOpenTask(item.taskId!)}>{item.taskId}</button>}
      </p>
      {item.isError && item.errorDetail && <p className="tool-error-detail">{item.errorDetail}</p>}
      {open && hasArgs && <pre className="tool-args-pre">{formatArgs(item.args)}</pre>}
    </div>
  );
}

// Consecutive tool calls fold into one line; a dispatched task stays out of the fold because it has its own card.
const foldable = (item: TimelineItem) => item.kind === "tool" && item.tool !== "stay_silent" && !(item.tool === "dispatch_task" && item.taskId);
function blocks(timeline: TimelineItem[]) {
  const out: TimelineItem[][] = [];
  for (const item of timeline) {
    const last = out[out.length - 1];
    if (foldable(item) && last && foldable(last[0]!)) last.push(item);
    else out.push([item]);
  }
  return out;
}

function ToolRun({ items, onOpenTask }: { items: TimelineItem[]; onOpenTask: Props["onOpenTask"] }) {
  const t = useT();
  const failed = items.some(item => item.isError);
  const [open, setOpen] = useState(failed);
  const names = [...new Set(items.map(item => toolName(item.tool!)))];
  return (
    <div className={`tool-fold${failed ? " failed" : ""}`}>
      <button className="tool-fold-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Wrench /><span>{t.sessions.usedTools(items.length)}</span>
        <small>{names.slice(0, 4).join("、")}{names.length > 4 ? "…" : ""}</small>
        {failed && <b>{t.sessions.toolFailed}</b>}
        {open ? <CaretDown /> : <CaretRight />}
      </button>
      {open && <div className="tool-fold-body">{items.map(item => <ToolCall key={item.id} item={item} onOpenTask={onOpenTask} />)}</div>}
    </div>
  );
}

function TaskCard({ item, task, onOpenTask }: { item: TimelineItem; task?: Task; onOpenTask: Props["onOpenTask"] }) {
  const t = useT();
  let brief = task?.brief ?? "";
  if (!brief) try { brief = String(JSON.parse(item.args ?? "{}").brief ?? ""); } catch { /* arguments still streaming */ }
  return (
    <button className="task-card" onClick={() => onOpenTask(item.taskId!)}>
      <span className="task-card-label"><ListChecks />{t.sessions.dispatched}</span>
      <span className="task-card-title">{brief.replace(/[#*`>]/g, "").split("\n").find(line => line.trim())}</span>
      <span className="task-card-meta">
        {task && <StageChip stage={stageOf(task)} />}
        {task?.runner && <RunnerLabel runner={task.runner} />}
        <time>{clock(item.at)}</time>
        <CaretRight />
      </span>
    </button>
  );
}

function Item({ item, tasks, pending, onAnswer, onOpenTask }: {
  item: TimelineItem; tasks: Task[]; pending: PermissionRequest[];
  onAnswer: Props["onAnswer"]; onOpenTask: Props["onOpenTask"];
}) {
  const t = useT();
  switch (item.kind) {
    case "user": {
      const label = item.sourceLabel && (t.pluginNames[item.source ?? ""] ?? item.sourceLabel);
      return (
        <article className="msg user">
          {item.text && <Markdown text={item.text} />}
          <Attachments files={item.attachments} />
          <time>{label && `${label} · `}{clock(item.at)}</time>
        </article>
      );
    }
    case "message":
      return (
        <article className="msg assistant">
          {item.text && <Markdown text={item.text} />}
          <Attachments files={item.attachments} />
          <time>{clock(item.at)}</time>
        </article>
      );
    // Intermediate text, or a final answer withheld by stay_silent.
    case "assistant":
      return (
        <article className="draft">
          <span className="process-label">{item.silent ? t.steps.silent(item.reason) : t.steps.draft}</span>
          <Markdown text={item.text} />
        </article>
      );
    case "thinking":
      return (
        <details className="thinking">
          <summary><span className="process-label">{t.steps.thinking}</span> {item.text.split("\n")[0]}</summary>
          <Markdown text={item.text} />
        </details>
      );
    case "tool":
      // stay_silent only marks the turn; the silent draft above already shows its reason.
      if (item.tool === "stay_silent") return null;
      if (item.tool === "dispatch_task" && item.taskId) return <TaskCard item={item} task={tasks.find(task => task.taskId === item.taskId)} onOpenTask={onOpenTask} />;
      return <ToolCall item={item} onOpenTask={onOpenTask} />;
    case "report": {
      const failed = /^task \S+ failed/i.test(item.text);
      const body = item.text.replace(/^task \S+ (finished|failed):\s*/i, "");
      return (
        <article className={`report ${failed ? "failed" : ""}`}>
          <header>
            {failed ? <WarningCircle weight="fill" /> : <CheckCircle weight="fill" />}
            <span>{failed ? t.reportFailed : t.reportDone}</span>
            {item.taskId && <code>{item.taskId}</code>}
            <time>{clock(item.at)}</time>
          </header>
          <Markdown text={body} />
          {item.taskId && <button className="link" onClick={() => onOpenTask(item.taskId!)}>{t.viewProcess}</button>}
        </article>
      );
    }
    case "permission": {
      const open = pending.filter(request => request.taskId === item.taskId && request.audience === "user");
      if (open.length) {
        return <>{open.map(request => <ApprovalCard key={request.id} request={request} onAnswer={onAnswer} inline />)}</>;
      }
      return (
        <p className="chat-note resolved"><HandPalm /> {item.text} · {t.resolved} <time>{clock(item.at)}</time></p>
      );
    }
    case "notice":
      if (item.source === "compaction") return (
        <details className="compacted">
          <summary>{t.compacted} <time>{clock(item.at)}</time></summary>
          <Markdown text={item.text} />
        </details>
      );
      return <p className="chat-note">{item.text} <time>{clock(item.at)}</time></p>;
  }
}

export function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function Attachments({ files }: { files?: Attachment[] }) {
  const t = useT();
  if (!files?.length) return null;
  return (
    <ul className="attachments">
      {files.map(file => (
        <li key={file.sha256 + file.name}>
          {file.url
            ? <a className="attachment" href={file.url} download={file.name} title={t.attach.download}>
                <DownloadSimple /><span>{file.name}</span><small>{fileSize(file.size)}</small>
              </a>
            : <span className="attachment" title={file.path}>
                <FileIcon /><span>{file.name}</span><small>{fileSize(file.size)}</small>
              </span>}
        </li>
      ))}
    </ul>
  );
}

const maxUpload = 25 * 1024 * 1024;

export function Composer({ busy, onSend, onStop, attach = true, placeholder, quote, onClearQuote }: {
  busy: boolean; onSend: (text: string, file?: File) => Promise<void>; onStop: () => void; attach?: boolean; placeholder?: string;
  quote?: string; onClearQuote?: () => void;
}) {
  const t = useT();
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [tooLarge, setTooLarge] = useState(false);
  const [sending, setSending] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);

  function pick(next: File | undefined) {
    if (!next) return;
    setTooLarge(next.size > maxUpload);
    setFile(next.size > maxUpload ? null : next);
  }

  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  useEffect(() => { if (quote) area.current?.focus(); }, [quote]);

  async function submit() {
    const value = text.trim();
    if ((!value && !file) || sending) return;
    setSending(true);
    try {
      await onSend(value, file ?? undefined);
      setText("");
      setFile(null);
    } finally {
      setSending(false);
      area.current?.focus();
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter confirms an IME candidate while composing Chinese; only send outside composition.
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  }

  const ready = Boolean(text.trim() || file);
  return (
    <div className="composer-wrap"
      onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDrop={event => { if (attach && event.dataTransfer.files.length) { event.preventDefault(); pick(event.dataTransfer.files[0]); } }}>
      {quote && (
        <div className="composer-file">
          <span className="attachment composer-quote"><ArrowBendUpLeft /><small>{t.replyingTo}</small><span>{quote}</span>
            <button className="icon-btn" onClick={onClearQuote} title={t.attach.remove} aria-label={t.attach.remove}><X /></button>
          </span>
        </div>
      )}
      {(file || tooLarge) && (
        <div className="composer-file">
          {file
            ? <span className="attachment"><FileIcon /><span>{file.name}</span><small>{fileSize(file.size)}</small>
                <button className="icon-btn" onClick={() => setFile(null)} title={t.attach.remove} aria-label={t.attach.remove}><X /></button>
              </span>
            : <span className="composer-file-error">{t.attach.tooLarge}</span>}
        </div>
      )}
      <div className="composer">
        {attach && <>
          <input ref={picker} type="file" hidden onChange={event => { pick(event.target.files?.[0]); event.target.value = ""; }} />
          <button className="icon-btn" onClick={() => picker.current?.click()} title={t.attach.add} aria-label={t.attach.add}><Paperclip /></button>
        </>}
        <textarea ref={area} rows={1} value={text} placeholder={placeholder ?? t.placeholder}
          onChange={event => setText(event.target.value)} onKeyDown={onKeyDown}
          onPaste={event => {
            const pasted = attach && [...event.clipboardData.items].find(entry => entry.kind === "file")?.getAsFile();
            if (pasted) { event.preventDefault(); pick(pasted); }
          }} />
        {busy && !ready
          ? <button className="icon-btn" onClick={onStop} title={t.stop} aria-label={t.stop}><Stop weight="fill" /></button>
          : <button className="icon-btn primary" onClick={() => void submit()} disabled={!ready || sending}
              title={t.send} aria-label={t.send}><ArrowUp weight="bold" /></button>}
      </div>
    </div>
  );
}
