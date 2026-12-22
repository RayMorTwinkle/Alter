import { attachmentName, AttachmentTooLarge, maxAttachmentBytes, type AttachmentStore } from "@alter/core";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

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

export async function saveResource(dataDir: string, key: string, type: "file" | "image",
  resource: { stream: Readable; disposition: string; mime?: string }) {
  const dir = resolve(dataDir, "downloads");
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await lstat(dir)).isDirectory()) throw new Error("飞书下载目录必须是本地目录");
    const path = resolve(dir, randomUUID() + "-" + attachmentName(filename(resource.disposition, key)));
    const file = await open(path, "wx", 0o600);
    try {
      const output = file.createWriteStream();
      await pipeline(resourceBytes(resource), output);
      return { path, type, mime: resource.mime, size: output.bytesWritten };
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    } finally { await file.close(); }
  } finally { resource.stream.destroy(); }
}
