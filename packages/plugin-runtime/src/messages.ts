import { PassThrough } from "node:stream";
import { maxAttachmentBytes, type Attachment, type AttachmentStore, type LocalAttachment } from "@alter/plugin-sdk";
import { HostError } from "@alter/core";
import { record } from "./manifest.ts";

// Only pass constant diagnostics here. Filesystem and transport errors stay private.
export function checkInput(value: unknown, message: string): asserts value {
  if (!value) throw new HostError(message,"invalid");
}

export function transfers(store: AttachmentStore, signal: AbortSignal, owner: string, delivery?: LocalAttachment) {
  type Upload = { stream: PassThrough; result: Promise<Attachment>; size: number };
  const uploads = new Map<string, Upload>();
  signal.addEventListener("abort", () => {
    for (const { stream } of uploads.values()) stream.destroy(new Error("Plugin stopped"));
    uploads.clear();
  }, { once: true });
  return async (method: string, p: unknown, emit?: (value: unknown) => void | Promise<void>) => {
    checkInput(record(p), "Invalid transfer");
    if (method === "attachments.read") {
      checkInput(typeof p.path === "string", "Invalid attachment path");
      const file = p.path ? await store.read(p.path) : delivery;
      checkInput(file && file.content.length <= maxAttachmentBytes, "Invalid attachment");
      for (let i = 0; i < file.content.length; i += 262144) {
        signal.throwIfAborted();
        await emit?.(file.content.subarray(i,i+262144).toString("base64"));
      }
      return { name: file.name, type: file.type };
    }
    if (method === "attachments.open") {
      checkInput(uploads.size < 8 && typeof p.name === "string" && p.source === owner, "Invalid upload");
      const id = crypto.randomUUID(), stream = new PassThrough();
      stream.on("error", () => {}); // May be cancelled before the store starts reading.
      const result = store.receive({ name:p.name, source:owner, bytes:stream,
        type: typeof p.type === "string" ? p.type : undefined, at:typeof p.at === "number" ? p.at : undefined,
        idempotencyKey: typeof p.idempotencyKey === "string" ? p.idempotencyKey : undefined });
      void result.catch(() => stream.destroy());
      uploads.set(id,{stream,result,size:0});
      return id;
    }
    checkInput(typeof p.id === "string", "Invalid upload");
    const upload = uploads.get(p.id);
    checkInput(upload, "Unknown upload");
    const {stream,result} = upload;
    if (method === "attachments.write") {
      checkInput(typeof p.data === "string" && p.data.length <= 350000, "Invalid upload chunk");
      const bytes = Buffer.from(p.data,"base64");
      checkInput((upload.size += bytes.length) <= maxAttachmentBytes, "Attachment too large");
      await new Promise<void>((resolve,reject) => stream.write(bytes, err => err ? reject(err) : resolve()));
      return;
    }
    uploads.delete(p.id);
    if (method === "attachments.end") { stream.end(); return result; }
    stream.destroy(new Error("Upload cancelled"));
  };
}
