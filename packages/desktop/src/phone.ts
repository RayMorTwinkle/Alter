import { net, Notification, session } from "electron";
import { setTimeout as delay } from "node:timers/promises";
import type { NativeNotification } from "../../node-protocol/src/phone.ts";

// The macOS tray survives closing the window. Use the signed-in Electron session even without a renderer.
export function listenPhone(origin: () => string, show: () => void) {
  const shown = new Map<string, { title: string; notice: Notification; timer: NodeJS.Timeout }>();
  function close(id: string) {
    const entry = shown.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.notice.close();
    shown.delete(id);
  }
  function sync(items: NativeNotification[]) {
    const now = Date.now();
    for (const id of shown.keys()) if (!items.some(n => n.id === id)) close(id);
    for (const item of items) {
      const ttl = (item.expiresAt ?? item.at + 120_000) - now;
      if (ttl <= 0 || shown.get(item.id)?.title === item.title) continue;
      const silent = shown.has(item.id);
      close(item.id);
      const notice = new Notification({ title: item.title, body: item.body ?? "Alter", silent,
        timeoutType: item.ongoing ? "never" : "default" });
      notice.on("click", show);
      notice.show();
      shown.set(item.id, { title: item.title, notice, timer: setTimeout(() => close(item.id), ttl) });
    }
  }
  let controller: AbortController | undefined;
  function restart() {
    controller?.abort();
    sync([]);
    const { signal } = controller = new AbortController();
    void (async () => {
      while (!signal.aborted) {
        try {
          const response = await net.fetch(new URL("/api/events?phone=1", origin()).href,
            { credentials: "include", redirect: "error", signal });
          if (response.ok && response.body && response.headers.get("content-type")?.startsWith("text/event-stream")) {
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let pending = "";
            while (!signal.aborted) {
              const { value, done } = await reader.read();
              if (done || signal.aborted) break;
              pending += decoder.decode(value, { stream: true });
              const frames = pending.split(/\r?\n\r?\n/);
              pending = frames.pop()!;
              for (const frame of frames) {
                const data = /^event: phone\r?\ndata: (.+)$/.exec(frame)?.[1];
                if (data) sync(JSON.parse(data));
              }
            }
          } else await response.body?.cancel();
        } catch { /* Reconnect after a session change or a temporary loss of the Brain. */ }
        await delay(3000, undefined, { signal }).catch(() => {});
      }
    })();
  }
  const cookies = session.defaultSession.cookies;
  const changed = (_event: unknown, cookie: Electron.Cookie) => { if (cookie.name.startsWith("alter_")) restart(); };
  if (Notification.isSupported()) {
    cookies.on("changed", changed);
    restart();
  }
  return {
    reconnect: () => { if (Notification.isSupported()) restart(); },
    stop: () => { cookies.off("changed", changed); controller?.abort(); sync([]); },
  };
}
