import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { monoPcm16Header } from "@alter/core/audio";
import { speechUsageHeader } from "@alter/node-protocol";
import { json, jsonObject, readBody } from "@alter/core/http";
import { HttpError } from "@alter/core/static";
import type { TokenUsage } from "./accounts.ts";
import { modelEndpoint } from "@alter/core/model-upstream";

type Kind = "asr" | "tts";
const invalid = () => new HttpError(502, "Invalid speech response");

async function transcription(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 5_760_044) { req.resume(); throw new HttpError(413, "Audio too large"); }
    chunks.push(chunk);
  }
  const wav = Buffer.concat(chunks);
  if (size <= 44 || size % 2 || !wav.subarray(0, 44).equals(monoPcm16Header(size - 44, 16000)))
    throw new HttpError(400, "Expected mono PCM16 WAV at 16000 Hz");
  const data = "data:audio/wav;base64," + wav.toString("base64");
  return { estimate: Math.ceil((size - 44) / 32000), stream: false,
    messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data } }] }] };
}

async function synthesis(req: IncomingMessage, voice: string) {
  const { text, style = "", stream = false } = jsonObject(await readBody(req, 16384));
  if (typeof text !== "string" || !text.trim() || text.length > 2000 ||
      typeof style !== "string" || style.length > 256 || typeof stream !== "boolean")
    throw new HttpError(400, "Invalid speech input");
  const messages = style ? [{ role: "user", content: style }] : [];
  messages.push({ role: "assistant", content: text });
  return { estimate: Array.from(style + text).length, stream, messages, audio: { voice, format: stream ? "pcm16" : "wav" } };
}

function decode(data: unknown) {
  if (typeof data !== "string" || !data.length) throw invalid();
  const bytes = Buffer.from(data, "base64");
  if (bytes.toString("base64") !== data) throw invalid();
  return bytes;
}

async function* events(reply: Response) {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const bytes of reply.body!) {
    pending += decoder.decode(bytes, { stream: true });
    let end;
    while ((end = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, end).trim();
      pending = pending.slice(end + 1);
      if (!line.startsWith("data:")) continue;
      const raw = line.slice(5).trim();
      if (raw === "[DONE]") return;
      if (raw) yield raw;
    }
    if (pending.length > 4_000_000) throw invalid();
  }
  throw invalid(); // An interrupted stream must not look like a complete utterance.
}

// Retry only the recognition request. Never replay audio already sent to a caller.
async function upstream(url: URL, headers: Record<string, string>, body: string, asr: boolean, realtime: boolean, signal: AbortSignal) {
  for (let attempt = 0; ; attempt++) {
    if (attempt) await delay(250 * attempt, undefined, { signal });
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(asr ? 30000 : 90000)]);
    try {
      const reply = await fetch(url, { method: "POST", headers, body, signal: timeout, redirect: "error" });
      if (!reply.ok) {
        await reply.body?.cancel();
        if (reply.status === 408 || reply.status === 429 || reply.status >= 500) throw Error();
        throw new HttpError(502, "Speech request rejected");
      }
      // Read the ASR body inside the retry boundary in case the connection drops.
      return { reply, timeout, transcript: asr ? await reply.text() : undefined };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (realtime || !asr || attempt >= 2 || signal.aborted) throw new HttpError(502, "Speech unavailable");
    }
  }
}

export async function serveSpeech(req: IncomingMessage, res: ServerResponse, kind: Kind, env: NodeJS.ProcessEnv,
  signal: AbortSignal, usage: (raw: string) => TokenUsage | undefined, admit: () => (tokens: TokenUsage) => void) {
  const asr = kind === "asr";
  const prefix = asr ? "ALTER_ASR_" : "ALTER_TTS_";
  const base = URL.parse(env[prefix + "URL"] ?? "");
  const key = env[prefix + "API_KEY"], model = env[prefix + "MODEL"], voice = env.ALTER_TTS_VOICE || "冰糖";
  if (!base || base.protocol !== "https:" || base.username || base.password || !key || !model)
    throw new HttpError(503, "Speech unavailable");
  if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== (asr ? "audio/wav" : "application/json"))
    throw new HttpError(415, "Invalid speech content type");
  const { estimate, ...input } = asr ? await transcription(req) : await synthesis(req, voice);
  signal.throwIfAborted();
  const charge = admit();
  const url = modelEndpoint(base.href, "/chat/completions");
  const headers = { "content-type": "application/json", [asr ? "authorization" : "api-key"]: asr ? "Bearer " + key : key };
  const body = JSON.stringify({ model, ...input });
  const { reply, timeout, transcript } = await upstream(url, headers, body, asr, req.headers["x-alter-realtime"] === "1", signal);
  const trailers = req.headers.te === "trailers";
  function settle(tokens?: TokenUsage) {
    const billed = tokens && tokens.inputTokens + tokens.outputTokens > 0 ? tokens : { inputTokens: estimate, outputTokens: 0 };
    charge(billed);
    const counts = billed.inputTokens + "," + billed.outputTokens;
    if (!input.stream) res.setHeader(speechUsageHeader, counts);
    else if (trailers && !res.destroyed) res.addTrailers({ [speechUsageHeader]: counts });
  }

  try {
    if (input.stream) {
      let size = 0, tokens: TokenUsage | undefined;
      try {
        for await (const raw of events(reply)) {
          const event = JSON.parse(raw);
          if (event.error) throw invalid();
          tokens = usage(raw) ?? tokens;
          const data = event.choices?.[0]?.delta?.audio?.data;
          if (!data) continue;
          const pcm = decode(data);
          if (!size) res.writeHead(200, { "Content-Type": "audio/pcm; rate=24000; channels=1",
            "Cache-Control": "no-store", "X-Accel-Buffering": "no", ...(trailers && { Trailer: speechUsageHeader }) });
          size += pcm.length;
          if (!res.write(pcm)) await once(res, "drain", { signal: timeout });
        }
        if (!size || size % 2) throw invalid();
      } finally {
        if (size) settle(tokens);
      }
      res.end();
      return;
    }
    const raw = transcript ?? await reply.text();
    const message = JSON.parse(raw).choices?.[0]?.message;
    if (asr) {
      const text = message?.content;
      if (typeof text !== "string" || text.length > 32000) throw invalid();
      settle(usage(raw));
      return json(res, 200, { text });
    }
    const wav = decode(message?.audio?.data);
    if (wav.length <= 44 || wav.toString("latin1", 0, 4) !== "RIFF" || wav.toString("latin1", 8, 12) !== "WAVE") throw invalid();
    settle(usage(raw));
    res.writeHead(200, { "Content-Type": "audio/wav", "Cache-Control": "no-store" }).end(wav);
  } catch {
    throw invalid();
  }
}
