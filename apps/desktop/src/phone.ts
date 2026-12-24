import { net, Notification, session } from "electron";
import { setTimeout as delay } from "node:timers/promises";
import type { NativeNotification } from "@alter/node-protocol";

// Last submission result, not a permission query or a guarantee of banner visibility.
export type NotificationStatus = "unknown" | "available" | "unavailable";

// The desktop tray survives closing the window. Use the signed-in Electron session even without a renderer.
export function listenNativeNotifications(origin: () => string, show: () => void, change: (status: NotificationStatus) => void,
  popup: { sync(items: NativeNotification[]): void; reset(): void }) {
  const supported = Notification.isSupported();
  let status: NotificationStatus = supported ? "unknown" : "unavailable";
  function update(next: NotificationStatus) {
    if (status === next) return;
    status = next;
    change(next);
  }
  const shown = new Map<string, { title: string; body?: string; ongoing?: boolean; notice: Notification; expiresAt?: number; timer?: NodeJS.Timeout }>();
  function close(id: string) {
    const entry = shown.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.notice.close();
    shown.delete(id);
  }
  function sync(items: NativeNotification[]) {
    try { popup.sync(items); } catch (error) { console.error("同步通知弹窗失败", error); }
    if (!supported) return;
    const now = Date.now();
    for (const id of shown.keys()) if (!items.some(n => n.id === id)) close(id);
    for (const item of items) {
      const expiresAt = item.expiresAt;
      if (expiresAt !== undefined && expiresAt <= now) { close(item.id); continue; }
      const previous = shown.get(item.id);
      if (previous?.title === item.title && previous.body === item.body && previous.ongoing === item.ongoing && previous.expiresAt === expiresAt) continue;
      const silent = shown.has(item.id);
      close(item.id);
      const notice = new Notification({ title: item.title, body: item.body ?? "Alter", silent,
        timeoutType: item.ongoing ? "never" : "default" });
      notice.on("click", show);
      shown.set(item.id, { title: item.title, body: item.body, ongoing: item.ongoing, notice, expiresAt });
      function schedule() {
        const entry = shown.get(item.id);
        if (entry?.notice !== notice || expiresAt === undefined) return;
        const remaining = expiresAt - Date.now();
        if (remaining <= 0) close(item.id);
        else entry.timer = setTimeout(schedule, Math.min(2_147_483_647, remaining));
      }
      schedule();
      notice.once("show", () => {
        if (shown.get(item.id)?.notice === notice) update("available");
      });
      function failed(error: unknown) {
        console.error("系统通知发送失败", error);
        if (shown.get(item.id)?.notice !== notice) return;
        close(item.id);
        update("unavailable");
      }
      notice.once("failed", (_event, error) => failed(error));
      try { notice.show(); } catch (error) { failed(error); }
    }
  }
  let controller: AbortController | undefined;
  function resetSession() {
    popup.reset();
    for (const id of shown.keys()) close(id);
  }
  function restart() {
    controller?.abort();
    resetSession();
    const { signal } = controller = new AbortController();
    void (async () => {
      while (!signal.aborted) {
        try {
          const response = await net.fetch(new URL("/api/events?native=1", origin()).href,
            { credentials: "include", redirect: "error", signal });
          if (signal.aborted) break;
          if (response.status === 401 || response.status === 403) resetSession();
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
                const data = /^event: native\r?\ndata: (.+)$/.exec(frame)?.[1];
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
  cookies.on("changed", changed);
  restart();
  return {
    status: () => status,
    reconnect: restart,
    stop: () => { cookies.off("changed", changed); controller?.abort(); resetSession(); },
  };
}
