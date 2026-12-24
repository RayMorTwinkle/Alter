import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError } from "./static.ts";

export function readCookie(req: IncomingMessage, name: string) {
  return req.headers.cookie?.split(";").map(c => c.trim()).find(c => c.startsWith(name + "="))?.slice(name.length + 1);
}

export function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(data));
}

export async function readBody(req: IncomingMessage, limit = 1024 * 1024) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) { req.resume(); throw new HttpError(413, "Request too large"); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length).toString("utf8");
}

export function jsonObject(raw: string): Record<string, unknown> {
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* Invalid JSON uses the same error as an invalid top-level value. */ }
  throw new HttpError(400, "Expected a JSON object");
}

export async function body(req: IncomingMessage, optional = false): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  return optional && !raw.length ? {} : jsonObject(raw);
}

export function requestOrigin(req: IncomingMessage) {
  const protocol = ("encrypted" in req.socket && req.socket.encrypted) || req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
  const host = req.headers.host;
  if (!host || !/^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/.test(host)) throw new HttpError(400, "Invalid Host");
  return protocol + "://" + host;
}
