import type { RtcSignal, StreamRequest } from "@alter/node-protocol";
import { useSyncExternalStore } from "react";
import type { NativeNotificationAction, StreamTarget, StreamMessage } from "./types.ts";
import { nodeStreamUrl } from "./api.ts";

// RTT and jitter use getStats' native unit (seconds). Loss is cumulative.
export type CallStats = {
  rtt?: number; jitter?: number; packetsLost?: number;
  localCandidateType?: string; remoteCandidateType?: string;
};

export type CallPhase = "connecting" | "live" | "ended";
// `actions` are the notice's own invoke actions still meaningful once the stream runs here (e.g. hang up).
export type CallState = {
  nodeId: string; title: string; phase: CallPhase; startedAt?: number; muted: boolean; actions: NativeNotificationAction[];
  error?: string; reason?: string; weak?: boolean; stats?: CallStats;
};

let state: CallState | null = null;
const listeners = new Set<() => void>();
function set(next: CallState | null) { state = next; for (const l of listeners) l(); }
function patch(part: Partial<CallState>) { if (state) set({ ...state, ...part }); }

export function useCall() {
  return useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l); }, () => state);
}

type Session = {
  audio: HTMLAudioElement; mic?: MediaStream; pc?: RTCPeerConnection; ws?: WebSocket;
  timer?: number; statsTimer?: number;
};
let session: Session | null = null;

async function iceServers(): Promise<RTCIceServer[]> {
  // Standalone Brains have no Hub endpoint. Never persist temporary TURN credentials in the API cache.
  const response = await fetch("/gateway/rtc/ice-servers", { cache: "no-store", signal: AbortSignal.timeout(8000) });
  if (response.status === 404 || response.headers.get("content-type")?.includes("text/html"))
    return [{ urls: "stun:stun.cloudflare.com:3478" }];
  if (!response.ok) throw new Error("ICE 服务不可用");
  return (await response.json()).iceServers;
}

function summarize(report: RTCStatsReport): CallStats {
  const stats: CallStats = {};
  let pair: RTCIceCandidatePairStats | undefined;
  report.forEach(row => {
    if (row.type === "transport" && row.selectedCandidatePairId) pair = report.get(row.selectedCandidatePairId);
    if (!pair && row.type === "candidate-pair" && row.state === "succeeded" && row.nominated) pair = row;
    if (row.type === "inbound-rtp" && row.kind === "audio") {
      stats.jitter = row.jitter;
      stats.packetsLost = row.packetsLost;
    }
    if (row.type === "remote-inbound-rtp" && row.kind === "audio") stats.rtt = row.roundTripTime;
  });
  if (pair) {
    stats.rtt = pair.currentRoundTripTime ?? stats.rtt;
    stats.localCandidateType = report.get(pair.localCandidateId)?.candidateType;
    stats.remoteCandidateType = report.get(pair.remoteCandidateId)?.candidateType;
  }
  return stats;
}

function teardown(reason?: string, error?: string) {
  const s = session;
  session = null;
  if (s) {
    clearTimeout(s.timer);
    clearInterval(s.statsTimer);
    s.pc?.close();
    s.mic?.getTracks().forEach(t => t.stop());
    s.audio.pause();
    s.audio.srcObject = null;
    if (s.ws && s.ws.readyState <= WebSocket.OPEN) s.ws.close(1000);
  }
  if (state && state.phase !== "ended") patch({ phase: "ended", reason, error, weak: false });
}

async function connect(s: Session, target: StreamTarget) {
  const start = performance.now();
  function mark(stage: string) {
    if (session === s) console.debug("[call]", stage, Math.round(performance.now() - start));
  }
  const mic = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  }).catch(error => {
    if (error?.name === "NotAllowedError" && /Windows/.test(navigator.userAgent)) {
      throw new Error("windows-microphone-denied");
    }
    throw error;
  });
  if (session !== s) { mic.getTracks().forEach(t => t.stop()); return; }
  mark("mic");
  s.mic = mic;
  const ws = s.ws = new WebSocket(nodeStreamUrl(target));
  function send(message: StreamRequest) {
    if (session === s && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  }
  function fail() { if (session === s) teardown(undefined, "unreachable"); }
  s.timer = window.setTimeout(fail, 45000);
  // Opening the socket reserves the stream. Wait for mic permission, then overlap ICE credentials and upgrade.
  const opened = new Promise<void>((resolve, reject) => {
    ws.onopen = () => { mark("open"); resolve(); };
    ws.onclose = event => {
      reject(new Error("unreachable"));
      if (session !== s) return;
      teardown(undefined, event.code === 4409 ? "busy" : event.code !== 1000 ? "unreachable" : undefined);
    };
  });
  let queue = Promise.resolve();
  ws.onmessage = event => {
    queue = queue.then(() => receive(JSON.parse(event.data))).catch(fail);
  };
  const [servers] = await Promise.all([
    iceServers().then(value => { mark("servers"); return value; }), opened,
  ]);
  if (session !== s) return;
  const pc = s.pc = new RTCPeerConnection({ iceServers: servers });
  for (const track of mic.getAudioTracks()) {
    track.enabled = !state?.muted;
    pc.addTrack(track, mic);
  }
  pc.onconnectionstatechange = () => {
    if (session !== s) return;
    if (pc.connectionState === "failed" || pc.connectionState === "closed") return fail();
    if (pc.connectionState === "disconnected") {
      patch({ weak: true });
      clearTimeout(s.timer);
      s.timer = window.setTimeout(fail, 15000);
    } else if (pc.connectionState === "connected") {
      clearTimeout(s.timer);
      mark("connected");
      patch({ phase: "live", startedAt: state?.startedAt ?? Date.now(), weak: false });
      s.statsTimer ??= window.setInterval(() => {
        void pc.getStats().then(report => {
          if (session === s) patch({ stats: summarize(report) });
        }).catch(() => {}); // Sampling is optional and can race teardown.
      }, 2000);
    }
  };
  // Track unmute can precede actual audio. Bound diagnostic polling, including when the caller is silent.
  async function measureAudio(receiver: RTCRtpReceiver) {
    for (let i = 0; i < 60 && session === s; i++) {
      const report = await receiver.getStats();
      if (Array.from(report.values()).some(row => row.type === "inbound-rtp" && row.totalAudioEnergy > 0)) {
        mark("audio");
        return;
      }
      await new Promise(resolve => window.setTimeout(resolve, 50));
    }
  }
  pc.ontrack = ({ track, receiver }) => {
    if (session !== s || track.kind !== "audio") return;
    track.addEventListener("unmute", () => mark("unmute"), { once: true });
    void measureAudio(receiver).catch(() => {}); // Optional stats can race teardown.
    s.audio.srcObject = new MediaStream([track]);
    void s.audio.play().catch(() => { if (session === s) teardown(undefined, "无法播放通话音频"); });
  };
  const local: StreamRequest[] = [];
  let offered = false;
  pc.onicecandidate = ({ candidate: c }) => {
    const candidate = c && { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex };
    const message: StreamRequest = { type: "rtc.signal", signal: { type: "candidate", candidate } };
    if (offered) send(message);
    else local.push(message);
  };
  const pending: (RTCIceCandidateInit | null)[] = [];
  async function receive(msg: StreamMessage) {
    if (session !== s) return;
    if (msg.type === "stream.ended") {
      const error = msg.reason === "流已被占用" ? "busy" : msg.reason;
      return teardown(msg.reason, state?.phase === "connecting" ? error : undefined);
    }
    if (msg.type === "stream.ready") {
      mark("ready");
      return;
    }
    const signal: RtcSignal = msg.signal;
    if (signal.type === "answer") {
      mark("answer");
      await pc.setRemoteDescription(signal);
      for (const candidate of pending.splice(0)) await pc.addIceCandidate(candidate ?? undefined);
    } else if (signal.type === "candidate") {
      if (!pc.remoteDescription) pending.push(signal.candidate);
      else await pc.addIceCandidate(signal.candidate ?? undefined);
    }
  }
  send({ type: "stream.start", iceServers: servers });
  mark("start");
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  if (session !== s) return;
  mark("offer");
  send({ type: "rtc.signal", signal: { type: "offer", sdp: offer.sdp! } });
  offered = true;
  for (const message of local.splice(0)) send(message);
}

export function joinCall(target: StreamTarget, title: string, actions: NativeNotificationAction[] = []) {
  if (session) return;
  const s = session = { audio: new Audio() };
  set({ nodeId: target.nodeId, title, phase: "connecting", muted: false, actions });
  void connect(s, target).catch(error => {
    if (session === s) teardown(undefined, error instanceof Error ? error.message : "unreachable");
  });
}

export function setMuted(muted: boolean) {
  patch({ muted });
  session?.mic?.getAudioTracks().forEach(track => { track.enabled = !muted; });
}

export function leaveCall() { teardown("local"); }
export function dismissCall() { if (state?.phase === "ended") set(null); }
