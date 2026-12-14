import { monoPcm16Header } from "@alter/core/audio";
// Explicit, billable integration check. No deployed Hub, user audio or stored accounts.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { localSpeechToken } from "@alter/server/gateway-trust";
import { openAccounts } from "../src/accounts.ts";
import { manageInstances } from "../src/instances.ts";
import { modelProxy } from "../src/model-proxy.ts";

if (process.argv[2] !== "--live") throw Error("Pass --live to make billable speech requests");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^ALTER_(ASR|TTS)_/.test(k)));
for (const kind of ["ASR", "TTS"]) for (const field of ["URL", "API_KEY", "MODEL"]) {
  const key = "ALTER_" + kind + "_" + field;
  if (!env[key]) throw Error("Missing " + key);
}
const secret = randomBytes(32).toString("hex");
const accounts = await openAccounts(":memory:", 4700, "check", randomBytes(24).toString("hex"));
const instances = manageInstances({ adminPort: 0, gatewayPort: 0, usersDir: "", env, secret });
const proxy = modelProxy(accounts, instances, { env, secret });
const server = createServer((req, res) => proxy.proxy(req, res, req.url!, "127.0.0.1", () => {}));
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error();
  const base = "http://127.0.0.1:" + addr.port + "/gateway/llm/v1/audio/";
  async function post(body: string | Uint8Array<ArrayBuffer>) {
    const tts = typeof body === "string";
    const response = await fetch(base + (tts ? "speech" : "transcriptions"), { method: "POST", body,
      headers: { authorization: "Bearer " + localSpeechToken(secret), "content-type": tts ? "application/json" : "audio/wav" } });
    if (!response.ok) throw Error(response.status + " " + await response.text());
    return response;
  }
  const text = "你好，明天下午三点开会。";
  const wav = await (await post(JSON.stringify({ text }))).arrayBuffer();
  const start = performance.now();
  const chunks: Uint8Array[] = [];
  for await (const bytes of (await post(JSON.stringify({ text, stream: true }))).body!) {
    if (!chunks.length) console.log("First PCM (ms)", Math.round(performance.now() - start));
    chunks.push(bytes);
  }
  const pcm = Buffer.concat(chunks);
  console.log("WAV bytes", wav.byteLength, "PCM seconds", pcm.length / 48000);
  // Convert the synthetic 24 kHz utterance to a canonical 16 kHz WAV.
  const size = Math.floor(pcm.length / 6) * 4;
  const audio = Buffer.alloc(44 + size);
  monoPcm16Header(size, 16000).copy(audio);
  for (let i = 0; i < size; i += 4) {
    const j = i / 4 * 6;
    audio.writeInt16LE(pcm.readInt16LE(j), 44 + i);
    audio.writeInt16LE((pcm.readInt16LE(j + 2) + pcm.readInt16LE(j + 4)) / 2, 46 + i);
  }
  const result = await (await post(audio)).json() as { text: string };
  console.log({ text, recognized: result.text });
  if (!result.text.trim()) throw Error("Empty transcript");
  console.log(accounts.modelUsage(accounts.primaryAdmin()!.id, proxy.adminUsage().month));
} finally {
  server.close();
  await instances.close();
  accounts.close();
}
