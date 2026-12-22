import { request as http, type IncomingMessage } from "node:http";
import { request as https } from "node:https";
import { buffer, json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { HostAIError, type AlterApp } from "@alter/core";
import { modelProxyPath } from "@alter/core/model-upstream";
import { speechUsageHeader } from "@alter/node-protocol";
import { localSpeechToken, readGatewaySecret } from "@alter/core/gateway-trust";

function connection(env: NodeJS.ProcessEnv) {
  const base = env.ALTER_LLM_BASE_URL?.replace(/\/+$/, "");
  const key = env.ALTER_LLM_API_KEY;
  if (base?.endsWith(modelProxyPath) && key && /^(brain|instance)\./.test(key)) return { base, key };
  const port = Number(env.ALTER_GATEWAY_PORT || 4300);
  const secret = env.ALTER_AUTH === "gateway" && readGatewaySecret(env);
  if (!secret || !Number.isInteger(port)) throw new HostAIError("Hub required", "unavailable");
  return { base: "http://127.0.0.1:" + port + modelProxyPath, key: localSpeechToken(secret) };
}

export function pluginSpeech(nodes: AlterApp["nodes"], env: NodeJS.ProcessEnv, pluginId: string) {
  let nextTranscription = 0;

  async function request<T>(nodeId: string | null, capability: "speech.asr" | "speech.tts", body: string | Buffer,
    signal: AbortSignal, consume: (reply: IncomingMessage) => Promise<T>, realtime = false, thread?: string) {
    const asr = capability === "speech.asr";
    if (asr && !realtime) {
      const slot = Math.max(Date.now(), nextTranscription);
      nextTranscription = slot + 6100;
      if (slot > Date.now()) await delay(slot - Date.now(), undefined, { signal });
    }
    return nodes.runSpeech(pluginId, nodeId, capability, signal, async (active, report) => {
      const { base, key } = connection(env);
      const url = new URL(base + (asr ? "/audio/transcriptions" : "/audio/speech"));
      // Streaming usage arrives after the last PCM sample. Fetch hides HTTP trailers.
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const send = url.protocol === "https:" ? https : http;
        const req = send(url, { method: "POST", signal: active, headers: {
          ...(realtime && { "x-alter-realtime": "1" }), authorization: "Bearer " + key, "content-type": asr ? "audio/wav" : "application/json",
          "content-length": Buffer.byteLength(body), te: "trailers", connection: "TE, close",
        } }, resolve);
        req.once("error", reject);
        req.end(body);
      });
      try {
        if (response.statusCode !== 200) {
          const status = response.statusCode;
          if (response.headers["x-alter-speech-error"] === "quota") throw new HostAIError("Speech quota exhausted", "quota");
          throw new HostAIError(`Speech unavailable (HTTP ${status ?? "unknown"})`,
            status === 400 || status === 413 || status === 415 ? "invalid" :
            status === 403 || status === 401 ? "revoked" : status === 503 || status === 429 ? "unavailable" :
            status === 504 ? "timeout" : "upstream", status === 429 || (status ?? 500) >= 500);
        }
        const result = await consume(response);
        const counts = response.trailers[speechUsageHeader] ?? response.headers[speechUsageHeader];
        if (typeof counts === "string" && /^\d+,\d+$/.test(counts)) {
          const [input, output] = counts.split(",").map(Number);
          if (Number.isSafeInteger(input) && Number.isSafeInteger(output)) report(input!, output!);
        }
        return result;
      } finally { response.destroy(); }
    }, thread);
  }

  return {
    transcribe(audio: Buffer, signal: AbortSignal, nodeId: string | null, realtime = false, thread?: string) {
      return request(nodeId, "speech.asr", audio, signal, async response => {
        const result = await json(response) as { text: string };
        if (typeof result.text !== "string") throw new Error("Invalid transcription");
        return result.text;
      }, realtime, thread);
    },
    synthesize(nodeId: string | null, input: { text: string; style?: string; thread?: string }, signal: AbortSignal) {
      return request(nodeId, "speech.tts", JSON.stringify({ text: input.text, style: input.style, stream: false }), signal, buffer, false, input.thread);
    },
    streamPcm(nodeId: string | null, input: { text: string; style?: string; thread?: string }, signal: AbortSignal,
      write: (chunk: Uint8Array) => Promise<void>) {
      return request(nodeId, "speech.tts", JSON.stringify({ text: input.text, style: input.style, stream: true }), signal, async response => {
        // HTTP may split a 16-bit sample across reads.
        let tail: Uint8Array | undefined;
        for await (const chunk of response) {
          const bytes = tail ? Buffer.concat([tail, chunk]) : chunk;
          const end = bytes.length - bytes.length % 2;
          tail = end === bytes.length ? undefined : bytes.slice(end);
          if (end) await write(bytes.subarray(0, end));
        }
        if (tail) throw new Error("Truncated PCM");
      }, true, input.thread);
    },
  };
}
