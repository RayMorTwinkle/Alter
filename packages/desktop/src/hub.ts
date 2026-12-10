import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite } from "../../node/src/config.ts";

export const officialHub = "https://alter.raymor.top";
export type DesktopHub = { server: string; official: boolean };
export const hubInfo = (server: string): DesktopHub => ({ server, official: server === officialHub });
const selectionFile = (dir: string) => join(dir, "desktop-hub.json");

export function hubOrigin(input: unknown) {
  const url = typeof input === "string" && URL.parse(input.trim());
  if (!url || url.username || url.password) throw new Error("请输入有效的网关网址");
  const loopback = ["localhost", "[::1]"].includes(url.hostname) || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("网关网址必须使用 HTTPS，只有本机回环地址可以使用 HTTP");
  }
  return url.origin;
}

export function loadHub(dir: string): string | undefined {
  try { return hubOrigin(JSON.parse(readFileSync(selectionFile(dir), "utf8")).server); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("无法读取已保存的网关网址", (error as Error).message);
  }
}

export function saveHub(dir: string, server: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWrite(selectionFile(dir), JSON.stringify({ server }));
}
