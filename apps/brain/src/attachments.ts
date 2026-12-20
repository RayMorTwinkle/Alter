import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { AttachmentTooLarge, maxAttachmentBytes, submitMessage, type AlterApp } from "@alter/core";
import { nodeBearer, validNodePluginId } from "@alter/node-protocol";
import { json } from "@alter/core/http";
import { HttpError } from "@alter/core/static";

async function receive<T>(req: IncomingMessage, store: (bytes: AsyncIterable<Buffer>) => Promise<T>) {
  try {
    if (Number(req.headers["content-length"]) > maxAttachmentBytes) throw new AttachmentTooLarge();
    return await store(req.iterator({ destroyOnReturn: false }));
  } catch (error) {
    if (!(error instanceof AttachmentTooLarge)) throw error;
    req.resume();
    throw new HttpError(413, error.message);
  }
}

export async function uploadAttachment(app: AlterApp, req: IncomingMessage, res: ServerResponse) {
  if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/octet-stream") {
    throw new HttpError(415, "Content-Type must be application/octet-stream");
  }
  const query = new URL(req.url!, "http://localhost").searchParams;
  const name = query.get("name");
  const caption = query.get("text") ?? "";
  if (!name?.trim() || name.length > 512 || caption.length > 4000) throw new HttpError(400, "Expected a filename and optional text");
  const file = await receive(req, bytes => app.attachments.receive({ source: "web", name, type: query.get("type") ?? undefined, bytes }));
  const id = await submitMessage(app.main, caption, "web", undefined, undefined, [file]);
  return json(res, 202, { id, attachment: file });
}

export async function uploadNodeAttachment(app: AlterApp, req: IncomingMessage, res: ServerResponse) {
  const token = nodeBearer(req.headers.authorization);
  const node = token && await app.nodes.authenticate(token);
  if (!node) throw new HttpError(401, "Unauthorized node");
  const source = req.headers["x-alter-adapter-id"];
  const encoded = req.headers["x-alter-filename"];
  if (!validNodePluginId(source) || typeof encoded !== "string") throw new HttpError(400, "Expected X-Alter-Adapter-Id and X-Alter-Filename");
  let name: string;
  try { name = decodeURIComponent(encoded); }
  catch { throw new HttpError(400, "X-Alter-Filename must be a percent-encoded UTF-8 filename"); }
  if (!name.trim() || name.length > 512) throw new HttpError(400, "Invalid attachment filename");
  const type = req.headers["content-type"];
  if (type?.trim().toLowerCase().startsWith("multipart/") ||
      req.headers["content-encoding"] && req.headers["content-encoding"].toLowerCase() !== "identity")
    throw new HttpError(415, "Expected raw attachment bytes");
  return json(res, 201, await receive(req, bytes => app.nodes.uploadAttachment(node, { source, name, type, bytes })));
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
