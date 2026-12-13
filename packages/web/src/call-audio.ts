import { useSyncExternalStore } from "react";
import type { NativeNotificationAction, StreamTarget, StreamMessage } from "./types.ts";
import { nodeStreamUrl } from "./api.ts";

// Two-way call audio for a phone node, relayed by our own server (ADR-0044, "remote answer").
// Wire format: G.711 μ-law, 8 kHz mono, 20 ms (160-byte) binary WebSocket frames; text frames carry ready/ended.
// One call at a time per page; the state lives outside React so the banner, popup and panel share it.

export const RATE = 8000;
const FRAME = 160; // samples (and bytes) per 20 ms

export type CallPhase = "connecting" | "live" | "ended";
// `actions` are the notice's own invoke actions still meaningful once the stream runs here (e.g. hang up).
export type CallState = {
  nodeId: string; title: string; phase: CallPhase; startedAt?: number; muted: boolean; actions: NativeNotificationAction[];
  error?: string; reason?: string; weak?: boolean;
};

let state: CallState | null = null;
const listeners = new Set<() => void>();
function set(next: CallState | null) { state = next; for (const l of listeners) l(); }
function patch(part: Partial<CallState>) { if (state) set({ ...state, ...part }); }

export function useCall() {
  return useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l); }, () => state);
}

// Mic in: collect 128-sample render quanta into 20 ms μ-law frames. Speaker out: a small jitter buffer that
// waits for ~120 ms before playing, and drops the oldest audio past ~600 ms so a stalled link catches up.
const worklets = `
function ulaw(v) {
  let s = Math.round(v < 0 ? -v * 0x8000 : v * 0x7fff);
  const sign = v < 0 ? 0x80 : 0;
  s = Math.min(s, 32635) + 0x84;
  let e = 7;
  while (e > 0 && !(s & (0x80 << e))) e--;
  return ~(sign | (e << 4) | ((s >> (e + 3)) & 0x0f)) & 0xff;
}
function linear(code) {
  const u = ~code & 0xff, m = ((((u & 0x0f) << 3) + 0x84) << ((u >> 4) & 7)) - 0x84;
  return u & 0x80 ? -m : m;
}
class Mic extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Uint8Array(${FRAME}); this.n = 0; this.mute = false;
    this.port.onmessage = e => { this.mute = !!e.data.mute; }; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ulaw(this.mute ? 0 : Math.max(-1, Math.min(1, ch[i])));
      if (this.n === ${FRAME}) { this.port.postMessage(this.buf.buffer, [this.buf.buffer]); this.buf = new Uint8Array(${FRAME}); this.n = 0; }
    }
    return true;
  }
}
class Speaker extends AudioWorkletProcessor {
  constructor() { super(); this.q = []; this.off = 0; this.size = 0; this.primed = false;
    this.port.onmessage = e => { const f = Int16Array.from(new Uint8Array(e.data), linear); this.q.push(f); this.size += f.length;
      while (this.size > ${RATE * 0.6}) { const d = this.q.shift(); this.size -= d.length - this.off; this.off = 0; } }; }
  process(_inputs, outputs) {
    const out = outputs[0][0];
    if (!this.primed) { if (this.size < ${RATE * 0.12}) { out.fill(0); return true; } this.primed = true; }
    for (let i = 0; i < out.length; i++) {
      const f = this.q[0];
      if (!f) { out.fill(0, i); this.primed = false; break; }
      out[i] = f[this.off++] / 0x8000; this.size--;
      if (this.off === f.length) { this.q.shift(); this.off = 0; }
    }
    return true;
  }
}
registerProcessor("alter-mic", Mic);
registerProcessor("alter-speaker", Speaker);
`;

let session: { ws: WebSocket; ctx?: AudioContext; mic?: MediaStream; micNode?: AudioWorkletNode; watchdog?: number } | null = null;

async function startAudio(ws: WebSocket) {
  const s = session!;
  // Chrome resamples both the mic and the output to the context rate, so the wire stays 8 kHz end to end.
  const ctx = s.ctx = new AudioContext({ sampleRate: RATE, latencyHint: "interactive" });
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([worklets], { type: "text/javascript" })));
  const speaker = new AudioWorkletNode(ctx, "alter-speaker", { numberOfInputs: 0, outputChannelCount: [1] });
  speaker.connect(ctx.destination);
  ws.addEventListener("message", e => { if (typeof e.data !== "string") speaker.port.postMessage(e.data, [e.data]); });
  const mic = s.mic = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  if (session !== s) { mic.getTracks().forEach(t => t.stop()); return; }
  const micNode = s.micNode = new AudioWorkletNode(ctx, "alter-mic", { numberOfOutputs: 0 });
  micNode.port.onmessage = e => { if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 64 * 1024) ws.send(e.data); };
  micNode.port.postMessage({ mute: state?.muted ?? false });
  ctx.createMediaStreamSource(mic).connect(micNode);
  await ctx.resume();
}

function teardown(reason?: string, error?: string) {
  const s = session;
  session = null;
  if (s) {
    clearInterval(s.watchdog);
    s.mic?.getTracks().forEach(t => t.stop());
    void s.ctx?.close().catch(() => {});
    if (s.ws.readyState <= WebSocket.OPEN) s.ws.close(1000);
  }
  if (state && state.phase !== "ended") patch({ phase: "ended", reason, error });
}

export function joinCall(target: StreamTarget, title: string, actions: NativeNotificationAction[] = []) {
  const { nodeId, codec } = target;
  if (codec !== "pcmu/8000") throw new Error("不支持的音频编码");
  if (session) return;
  set({ nodeId, title, phase: "connecting", muted: false, actions });
  const ws = new WebSocket(nodeStreamUrl(target));
  ws.binaryType = "arraybuffer";
  let last = Date.now();
  session = { ws };
  ws.addEventListener("message", e => {
    if (session?.ws !== ws) return;
    last = Date.now();
    if (typeof e.data !== "string") return;
    let msg: StreamMessage;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === "stream.ready") {
      if (msg.codec !== codec) return teardown(undefined, "音频编码不匹配");
      patch({ phase: "live", startedAt: Date.now() });
      startAudio(ws).catch(err => { if (session?.ws === ws) teardown(undefined, (err as Error).message); });
    // Ending before audio started means it never connected; the reason is then the error to show.
    } else if (msg.type === "stream.ended") teardown(msg.reason, state?.phase === "connecting" ? msg.reason : undefined);
  });
  ws.addEventListener("close", e => {
    if (session?.ws !== ws) return;
    teardown(undefined, e.code === 4409 ? "busy" : e.code !== 1000 && state?.phase !== "live" ? e.reason || "unreachable" : undefined);
  });
  // The phone sends 50 frames a second while live; a gap means the relay or the phone stalled.
  session.watchdog = window.setInterval(() => {
    if (state?.phase === "live") { const weak = Date.now() - last > 1500; if (weak !== state.weak) patch({ weak }); }
  }, 500);
}

export function setMuted(muted: boolean) {
  patch({ muted });
  session?.micNode?.port.postMessage({ mute: muted });
}

export function leaveCall() { teardown("local"); }
export function dismissCall() { if (state?.phase === "ended") set(null); }
