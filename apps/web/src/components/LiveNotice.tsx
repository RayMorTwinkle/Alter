import { BellRinging, CaretUp, Microphone, MicrophoneSlash, Waveform } from "@phosphor-icons/react";
import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { dismissCall, joinCall, leaveCall, setMuted, useCall, type CallState } from "../call-audio.ts";
import { useT } from "../i18n.tsx";
import type { NativeNotificationAction, Node, Notification } from "../types.ts";

// Live notices (ADR-0046 notify.live): any plugin's ongoing notice with declared actions. The card renders
// exactly what the plugin declared; a `stream` action joins the plugin's live audio on this device.

type LiveInput = Pick<Notification, "id" | "title" | "body" | "ongoing" | "dismissed" | "expiresAt" | "nodeId" | "actions">;
type Live = { id: string; title: string; body?: string; nodeId?: string; actions: NativeNotificationAction[] };

export function liveNotices(notices: LiveInput[]): Live[] {
  const now = Date.now();
  return notices.filter(n => n.ongoing && !n.dismissed && (n.expiresAt ?? Infinity) > now && n.actions?.length)
    .map(n => ({ id: n.id, title: n.title, body: n.body, nodeId: n.nodeId, actions: n.actions! }));
}

export function liveNotice(notices: LiveInput[], id?: string): Live | undefined {
  return liveNotices(notices).find(n => !id || n.id === id);
}

const actionClass = (a: NativeNotificationAction) =>
  a.style === "primary" ? "btn call-answer" : a.style === "danger" ? "btn call-hangup" : "btn";

// Runs one invoke action; returns false (with the error shown) when it failed, so the caller keeps its controls.
function useInvoke() {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  async function run(action: NativeNotificationAction) {
    if (action.type !== "invoke") return false;
    setBusy(action.id); setError("");
    try {
      await api.invokeNodePluginTool(action.invoke.nodeId, action.invoke.pluginId, action.invoke.tool, action.invoke.args ?? {});
      return true;
    } catch (err) { setError((err as Error).message); return false; }
    finally { setBusy(""); }
  }
  return { busy, error, run };
}

function NoticeActions({ notice, onDone }: { notice: Live; onDone?: () => void }) {
  const t = useT().liveNotice;
  const { busy, error, run } = useInvoke();
  // Invoke actions that still make sense while the stream runs here travel with it (danger ones, such as hang up).
  const kept = notice.actions.filter(a => a.type === "invoke" && a.style === "danger");
  const act = (a: NativeNotificationAction) => {
    if (a.type === "stream") { try { joinCall(a.stream, notice.title, kept); } catch { /* unsupported codec: nothing to join */ } return; }
    void run(a).then(ok => { if (ok && !a.keepOpen) onDone?.(); });
  };
  // Emphasised actions share the main row; plain ones sit underneath as quieter text buttons.
  const main = notice.actions.filter(a => a.style === "primary" || a.style === "danger");
  const more = notice.actions.filter(a => !main.includes(a));
  return <>
    {main.length > 0 && <div className="call-actions declared">
      {main.map(a => <button key={a.id} className={actionClass(a)} disabled={!!busy || a.disabled} onClick={() => act(a)}>{busy === a.id ? t.working : a.label}</button>)}
    </div>}
    {(more.length > 0 || error) && <span className="call-hint call-more">
      {more.map(a => <button key={a.id} className="link" disabled={!!busy || a.disabled} onClick={() => act(a)}>{busy === a.id ? t.working : a.label}</button>)}
      {error && <span className="phone-note error" role="alert">{error}</span>}
    </span>}
  </>;
}

function useClock(on: boolean) {
  const [, tick] = useState(0);
  useEffect(() => { if (!on) return; const id = setInterval(() => tick(n => n + 1), 1000); return () => clearInterval(id); }, [on]);
}

const elapsed = (sec: number) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;

// A live stream on this device. Leaving the stream only stops audio here; it never claims the other side ended.
function InStream({ call }: { call: CallState }) {
  const t = useT().liveNotice;
  useClock(call.phase === "live");
  const { busy, error, run } = useInvoke();
  const secs = call.startedAt ? Math.floor((Date.now() - call.startedAt) / 1000) : 0;
  const failure = call.error === "unreachable" ? t.unreachable
    : call.error === "windows-microphone-denied" ? t.windowsMicrophone : call.error;
  const status = call.phase === "connecting" ? t.connecting
    : call.phase === "ended" ? (call.error === "busy" ? t.busy : call.error ? `${t.failed}：${failure}` : t.left)
    : call.weak ? t.weak : elapsed(secs);
  return <>
    <div className="call-actions">
      {call.phase === "ended" ? <button className="btn" onClick={dismissCall}>{t.dismiss}</button> : <>
        <button className={`btn${call.muted ? " active" : ""}`} disabled={call.phase !== "live"} onClick={() => setMuted(!call.muted)}>
          {call.muted ? <MicrophoneSlash weight="fill" /> : <Microphone />} {call.muted ? t.unmute : t.mute}
        </button>
        {call.actions.map(a => (
          <button key={a.id} className={actionClass(a)} disabled={!!busy || a.disabled}
            onClick={() => void run(a).then(ok => { if (ok) leaveCall(); })}>{busy === a.id ? t.working : a.label}</button>
        ))}
        <button className="btn" onClick={leaveCall} title={t.leaveHint}>{t.leave}</button>
      </>}
    </div>
    <span className="call-hint">{error
      ? <span className="phone-note error" role="alert">{error}</span>
      : <span className={call.phase === "ended" || call.weak ? "call-warn" : ""}>{status}</span>}</span>
  </>;
}

// The card shared by the in-app banner and the desktop popup. A finished stream gives way to a newer notice.
function LiveCard({ notice, call, nodes, onClose, onCollapse, onDone }: {
  notice?: Live; call: CallState | null; nodes: Node[]; onClose?: () => void; onCollapse?: () => void; onDone?: () => void;
}) {
  const t = useT().liveNotice;
  const stream = call && (call.phase !== "ended" || !notice) ? call : null;
  const nodeId = stream?.nodeId ?? notice?.nodeId;
  const device = nodeId ? nodes.find(n => n.id === nodeId)?.name : undefined;
  const meta = [stream ? (stream.phase === "ended" ? t.left : t.live) : notice?.body, device].filter(Boolean).join(" · ");
  return <>
    <div className="call-popup-head">
      <span className={`call-pulse${stream ? " live" : ""}`}>{stream ? <Waveform weight="bold" /> : <BellRinging weight="fill" />}</span>
      <span className="call-who">{meta && <small>{meta}</small>}<b>{stream?.title ?? notice!.title}</b></span>
      {onClose ? <button className="icon-btn ghost" onClick={onClose} aria-label={t.dismiss}>×</button>
        : onCollapse && <button className="icon-btn ghost" onClick={onCollapse} aria-label={t.collapse} title={t.collapse}><CaretUp /></button>}
    </div>
    {stream ? <InStream call={stream} /> : <NoticeActions notice={notice!} onDone={onDone} />}
  </>;
}

const collapsedKey = "alter.notice.collapsed";
function readCollapsed(): string[] {
  try { return JSON.parse(sessionStorage.getItem(collapsedKey) ?? "[]"); } catch { return []; }
}

// The in-app notice layer: above every page and dialog, untouched by navigation. A live notice leaves only when it
// ends, is handled on any device, or the user collapses it, and collapsing keeps a pill that brings it back.
export function NoticeLayer({ notices, nodes }: { notices: LiveInput[]; nodes: Node[] }) {
  const t = useT().liveNotice;
  const call = useCall();
  const lives = liveNotices(notices);
  const [collapsed, setCollapsed] = useState<string[]>(readCollapsed);
  const toggle = (key: string, value: boolean) => setCollapsed(list => {
    const next = value ? [...new Set([...list, key])] : list.filter(k => k !== key);
    try { sessionStorage.setItem(collapsedKey, JSON.stringify(next)); } catch { /* per-tab convenience only */ }
    return next;
  });
  // The stream running here rides on the newest notice's card; other live notices stack underneath.
  const cards = [
    ...call || lives[0] ? [{ key: lives[0]?.id ?? "stream", notice: lives[0], call }] : [],
    ...lives.slice(1).map(notice => ({ key: notice.id, notice, call: null })),
  ];
  if (!cards.length) return null;
  const open = cards.filter(c => !collapsed.includes(c.key));
  const folded = cards.filter(c => collapsed.includes(c.key));
  return createPortal(<div className="notice-layer">
    {open.map(c => <div key={c.key} className="call-banner" role="alertdialog" aria-label={c.call?.title ?? c.notice!.title}>
      <LiveCard notice={c.notice} call={c.call} nodes={nodes}
        onClose={c.call?.phase === "ended" ? dismissCall : undefined} onCollapse={() => toggle(c.key, true)} />
    </div>)}
    {folded.length > 0 && <div className="notice-pills">
      {folded.map(c => <button key={c.key} className="notice-pill" onClick={() => toggle(c.key, false)} title={t.expand}>
        <span className={`call-pulse${c.call ? " live" : ""}`}>{c.call ? <Waveform weight="bold" /> : <BellRinging weight="fill" />}</span>
        <span>{c.call?.title ?? c.notice!.title}</span>
      </button>)}
    </div>}
  </div>, document.body);
}

type PopupBridge = { callPopup?: { close(): void; focusMain(): void; hold?(active: boolean): void } };
const popupBridge = () => (globalThis as { alterDesktop?: PopupBridge }).alterDesktop?.callPopup;

// The desktop's always-on-top window: the same card, alone. It is loaded ahead of time and hidden, so a live
// notice shows at once; it hides itself when the notice ends, but stays while a stream here runs or just ended.
export function NoticePopup({ id, notices, nodes }: { id?: string; notices: LiveInput[]; nodes: Node[] }) {
  const t = useT().liveNotice;
  const call = useCall();
  const notice = liveNotice(notices, id || undefined);
  const shown = useRef<string | undefined>(undefined);
  const active = !!call && call.phase !== "ended";
  useEffect(() => { popupBridge()?.hold?.(active); }, [active]);
  useEffect(() => {
    if (notice || call) shown.current = notice?.id ?? "stream";
    else if (shown.current) { shown.current = undefined; popupBridge()?.close(); }
  }, [notice?.id, !!call]);
  if (!notice && !call) return <div className="call-popup"><p className="group-hint">{t.over}</p></div>;
  const close = () => { dismissCall(); popupBridge()?.close(); };
  return <div className="call-popup" role="alertdialog" aria-label={call?.title ?? notice!.title}>
    <LiveCard notice={notice} call={call} nodes={nodes} onClose={active ? undefined : close} onDone={() => popupBridge()?.close()} />
  </div>;
}
