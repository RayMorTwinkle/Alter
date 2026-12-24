import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, lock } from "./config.ts";

const requestPath = (dir: string) => join(dir, "desktop-stop");
const statusPath = (dir: string) => join(dir, "desktop-helper.json");

export function desktopRun(dir: string) {
  try {
    lock(dir, "desktop-helper")();
    return undefined;
  } catch (error) {
    if ((error as { errcode?: number }).errcode !== 5) throw error;
  }
  try {
    const value = JSON.parse(readFileSync(statusPath(dir), "utf8"));
    if (Number.isSafeInteger(value.pid) && value.pid > 0 && typeof value.id === "string") {
      process.kill(value.pid, 0);
      return { pid: value.pid as number, id: value.id as string };
    }
  } catch { /* The helper may be starting or exiting. */ }
}

export function requestDesktopStop(dir: string, id: string) {
  atomicWrite(requestPath(dir), id, true);
}

export function watchDesktopStop(dir: string, stop: () => void) {
  const release = lock(dir, "desktop-helper");
  const id = randomUUID();
  try { atomicWrite(statusPath(dir), JSON.stringify({ id, pid: process.pid }), true); }
  catch (error) { release(); throw error; }
  const timer = setInterval(() => {
    try {
      if (readFileSync(requestPath(dir), "utf8") === id) {
        clearInterval(timer);
        stop();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("读取桌面节点停止请求失败", error);
    }
  }, 250).unref();
  return () => {
    clearInterval(timer);
    try {
      rmSync(statusPath(dir), { force: true });
      rmSync(requestPath(dir), { force: true });
    } finally { release(); }
  };
}
