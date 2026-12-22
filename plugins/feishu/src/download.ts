import { AttachmentTooLarge, maxAttachmentBytes, type AttachmentStore } from "@alter/plugin-sdk";
import type { Readable } from "node:stream";

function filename(disposition: string, fallback: string) {
  const encoded = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition)?.[1];
  let name = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(disposition)?.slice(1).find(Boolean) ?? fallback;
  if (encoded) {
    try { name = decodeURIComponent(encoded.trim()); } catch { /* Use the ordinary filename. */ }
  }
  return name;
}

export type FeishuResource = { stream: Readable; disposition: string; mime?: string };

async function* resourceBytes({ stream, disposition, mime }: FeishuResource) {
  // Feishu can return an API error as HTTP 200 JSON. Named JSON files are ordinary attachments.
  const buffered: Buffer[] = [];
  let envelope = !disposition && !!mime?.includes("application/json");
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maxAttachmentBytes) throw new AttachmentTooLarge();
    if (envelope && size <= 64 * 1024) buffered.push(chunk);
    else {
      if (envelope) { yield* buffered; envelope = false; }
      yield chunk;
    }
  }
  if (!envelope) return;
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(buffered).toString("utf8")); } catch { /* Keep valid downloads verbatim. */ }
  if (typeof parsed?.code === "number" && parsed.code !== 0 && typeof parsed.msg === "string") {
    throw new Error(`Feishu messageResource.get failed (${parsed.code})`);
  }
  yield* buffered;
}

export async function receiveResource(store: AttachmentStore, resource: FeishuResource, fallback: string, at?: number, idempotencyKey?: string) {
  try {
    return await store.receive({ source: "feishu", name: filename(resource.disposition, fallback),
      type: resource.mime, at, idempotencyKey, bytes: resourceBytes(resource) });
  } finally { resource.stream.destroy(); }
}
