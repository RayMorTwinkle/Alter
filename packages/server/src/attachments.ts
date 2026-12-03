import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { AttachmentTooLarge, maxAttachmentBytes, submitMessage, type AlterApp } from "@alter/core";
import { json } from "./http.ts";
import { HttpError } from "./static.ts";

export async function uploadAttachment(app: AlterApp, req: IncomingMessage, res: ServerResponse) {
  if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/octet-stream") {
    throw new HttpError(415, "Content-Type must be application/octet-stream");
  }
  const query = new URL(req.url!, "http://localhost").searchParams;
  const name = query.get("name");
  const caption = query.get("text") ?? "";
  if (!name?.trim() || name.length > 512 || caption.length > 4000) throw new HttpError(400, "Expected a filename and optional text");
  try {
    if (Number(req.headers["content-length"]) > maxAttachmentBytes) throw new AttachmentTooLarge();
    const file = await app.attachments.receive({ source: "web", name, type: query.get("type") ?? undefined,
      bytes: req.iterator({ destroyOnReturn: false }) });
    const id = await submitMessage(app.main, caption, "web", undefined, undefined, [file]);
    return json(res, 202, { id, attachment: file });
  } catch (error) {
    if (!(error instanceof AttachmentTooLarge)) throw error;
    req.resume();
    throw new HttpError(413, error.message);
  }
}

export async function downloadAttachment(app: AlterApp, id: string, req: IncomingMessage, res: ServerResponse) {
  const attachment = await app.attachments.download(id);
  if (!attachment) throw new HttpError(404, "Attachment not found");
  const encoded = encodeURIComponent(attachment.name).replace(/['()*]/g, char => "%" + char.charCodeAt(0).toString(16));
  res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": attachment.size,
    "Content-Disposition": "attachment; filename*=UTF-8''" + encoded, "Content-Security-Policy": "sandbox" });
  if (req.method === "HEAD") { attachment.stream.destroy(); return res.end(); }
  await pipeline(attachment.stream, res);
}
