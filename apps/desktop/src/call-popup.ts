import { BrowserWindow, screen, type WebContents, type WebPreferences } from "electron";
import type { NativeNotification } from "@alter/node-protocol";

type Notice = NativeNotification;

const placeholder = "data:text/html;charset=utf-8," + encodeURIComponent(
  "<body style='padding:24px;background:#f6f6f6;font:18px system-ui'>Alter · 新通知<br>正在加载，请稍候…</body>"
);

function isInteractiveNotice(item: Notice) {
  return !!item.ongoing && !!item.actions?.length;
}

export function createNoticePopup(origin: () => string, preferences: WebPreferences) {
  const width = 380, height = 168, inset = 16;
  let current: { win: BrowserWindow; ready: boolean; held: boolean; callId?: string } | undefined;
  let snapshot: Notice[] = [];
  let ringing: string | undefined;
  let expiry: NodeJS.Timeout | undefined;
  const dismissed = new Set<string>();

  function log(event: string, details: object = {}) {
    console.log("[call-popup]", event, { window: current?.win.id, ringing, ...details });
  }

  function hide(reason: string) {
    if (!current) return;
    log("hide", { reason });
    current.win.hide();
  }

  function destroy() {
    if (current) log("destroy");
    const previous = current;
    current = undefined;
    if (previous && !previous.win.isDestroyed()) previous.win.destroy();
  }

  function reset() {
    clearTimeout(expiry);
    snapshot = [];
    ringing = undefined;
    dismissed.clear();
    destroy();
  }

  function show() {
    if (!current || !ringing || dismissed.has(ringing)) return;
    const display = process.platform === "win32"
      ? screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) : screen.getPrimaryDisplay();
    const area = display.workArea;
    current.win.setPosition(area.x + area.width - width - inset, area.y + inset);
    current.win.showInactive();
    log("show", { ready: current.ready, visible: current.win.isVisible() });
  }

  function navigate(win: BrowserWindow, callId?: string) {
    const url = new URL("/app?popup=call", origin());
    if (callId) url.search += "&id=" + encodeURIComponent(callId);
    const page = { win, ready: false, held: false, callId };
    current = page;
    const id = win.id;
    async function request(target: string) {
      const started = Date.now();
      const details = { window: id, url: target === placeholder ? "data:call-placeholder" : target };
      log("load-start", details);
      try {
        await win.loadURL(target);
        log("load-complete", { ...details, ms: Date.now() - started, stale: current !== page });
        return true;
      } catch (error) {
        log("load-failed", { ...details, error, stale: current !== page });
        return false;
      }
    }
    async function open() {
      if (callId) {
        // Never gate native visibility on the network or the first renderer paint.
        show();
        await request(placeholder);
        if (current !== page) return;
      }
      const loaded = await request(url.href);
      if (current !== page) return;
      if (loaded) page.ready = true;
      else if (page.held) return;
      else if (callId) await request(placeholder);
      else destroy();
    }
    void open();
  }

  function load(callId?: string) {
    const win = new BrowserWindow({
      width, height,
      show: false, frame: false, transparent: true, resizable: false, fullscreenable: false,
      minimizable: false, maximizable: false, skipTaskbar: true, hiddenInMissionControl: true,
      acceptFirstMouse: true, alwaysOnTop: true, type: process.platform === "darwin" ? "panel" : undefined,
      focusable: true, webPreferences: { ...preferences, backgroundThrottling: false },
    });
    const id = win.id;
    log("create", { window: id, callId });
    win.setBackgroundColor("#f6f6f6");
    win.once("closed", () => {
      log("closed", { window: id });
      if (current?.win !== win) return;
      current = undefined;
    });
    win.setAlwaysOnTop(true, "floating");
    if (process.platform === "darwin") {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      win.excludedFromShownWindowsMenu = true;
    }
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", event => {
      log("blocked-navigation", { url: event.url });
      event.preventDefault();
    });
    win.webContents.on("will-redirect", event => {
      if (!event.isMainFrame) return;
      log("blocked-redirect", { url: event.url });
      event.preventDefault();
    });
    navigate(win, callId);
  }

  function sync(items: Notice[]) {
    clearTimeout(expiry);
    const now = Date.now();
    const active = items.filter(item => isInteractiveNotice(item) && (item.expiresAt ?? Infinity) > now);
    for (const id of dismissed) if (!active.some(item => item.id === id)) dismissed.delete(id);
    const latest = active.sort((a, b) => b.at - a.at)[0];
    log("sync", { items: items.map(item => ({
      id: item.id, interactive: isInteractiveNotice(item), ttl: (item.expiresAt ?? Infinity) - now,
    })), selected: latest?.id });
    if (latest?.expiresAt !== undefined) expiry = setTimeout(() => sync(active), Math.min(2_147_483_647, latest.expiresAt - now));

    // Keep the live document (including its microphone and socket) until hang-up.
    snapshot = active;
    if (current?.held) return;
    const previous = ringing;
    ringing = latest?.id;
    if (!latest) {
      if (previous) hide("ended");
      // The authenticated notification stream sends an initial snapshot even when idle.
      if (!current) load();
      else if (current.callId) navigate(current.win);
      return;
    }
    if (dismissed.has(latest.id)) {
      hide("dismissed");
      return;
    }
    if (current && previous === latest.id) return;
    if (current?.ready && !current.callId) return show();
    // Cold start: the generic page isn't ready. Target this call explicitly.
    destroy();
    load(latest.id);
  }

  return {
    sync, reset,
    owns: (sender: WebContents) => current?.win.webContents === sender,
    hold(active: boolean) {
      if (!current || current.held === active) return;
      current.held = active;
      log("hold", { active });
      if (!active) sync(snapshot);
    },
    close() {
      if (ringing) dismissed.add(ringing);
      hide("dismissed");
    },
  };
}
