import { BrowserWindow, screen, type WebContents, type WebPreferences } from "electron";
import type { NativeNotification } from "@alter/node-protocol";

type Notice = NativeNotification & { source?: string };

function isInteractiveNotice(item: Notice) {
  if (!item.ongoing) return false;
  if (item.actions && item.actions.length > 0) return true;
  // Older Brain feeds omitted source and actions; accept the phone ring ID format on those feeds.
  return item.source === undefined
    ? /^node-phone-.+-ring-.+$/.test(item.id)
    : item.source.startsWith("node-phone-");
}

export function createCallPopup(origin: () => string, preferences: WebPreferences) {
  const width = 380, height = 168, inset = 16;
  let current: { win: BrowserWindow; ready: boolean; callId?: string } | undefined;
  let ringing: string | undefined;
  let expiry: NodeJS.Timeout | undefined;
  const dismissed = new Set<string>();

  function destroy() {
    const previous = current;
    current = undefined;
    if (previous && !previous.win.isDestroyed()) previous.win.destroy();
  }

  function reset() {
    clearTimeout(expiry);
    ringing = undefined;
    dismissed.clear();
    destroy();
  }

  function show() {
    if (!current?.ready || !ringing || dismissed.has(ringing)) return;
    const area = screen.getPrimaryDisplay().workArea;
    current.win.setPosition(area.x + area.width - width - inset, area.y + inset);
    current.win.showInactive();
  }

  function navigate(win: BrowserWindow, callId?: string) {
    const url = new URL("/app?popup=call", origin());
    if (callId) url.search += "&id=" + encodeURIComponent(callId);
    const page = { win, ready: false, callId };
    current = page;
    void win.loadURL(url.href).then(() => {
      if (current !== page) return;
      page.ready = true;
      show();
    }).catch(error => {
      if (current !== page) return;
      console.error("加载来电弹窗失败", error);
      destroy();
    });
  }

  function load(callId?: string) {
    const win = new BrowserWindow({
      width, height,
      show: false, frame: false, transparent: true, resizable: false, fullscreenable: false,
      minimizable: false, maximizable: false, skipTaskbar: true, hiddenInMissionControl: true,
      acceptFirstMouse: true, alwaysOnTop: true, type: process.platform === "darwin" ? "panel" : undefined,
      webPreferences: preferences,
    });
    win.once("closed", () => {
      if (current?.win !== win) return;
      current = undefined;
    });
    win.setAlwaysOnTop(true, "floating");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.excludedFromShownWindowsMenu = true;
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", event => event.preventDefault());
    win.webContents.on("will-redirect", event => {
      if (event.isMainFrame) event.preventDefault();
    });
    navigate(win, callId);
  }

  function sync(items: Notice[]) {
    clearTimeout(expiry);
    const now = Date.now();
    const active = items.filter(item => isInteractiveNotice(item) && (item.expiresAt ?? item.at + 120_000) > now);
    for (const id of dismissed) if (!active.some(item => item.id === id)) dismissed.delete(id);
    const latest = active.sort((a, b) => b.at - a.at)[0];
    const previous = ringing;
    ringing = latest?.id;
    if (latest) expiry = setTimeout(() => sync(active), (latest.expiresAt ?? latest.at + 120_000) - now);

    if (!latest) {
      if (previous) current?.win.hide();
      // The authenticated phone stream sends an initial snapshot even when idle.
      if (!current) load();
      else if (current.callId) navigate(current.win);
      return;
    }
    if (dismissed.has(latest.id)) {
      current?.win.hide();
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
    close() {
      if (ringing) dismissed.add(ringing);
      current?.win.hide();
    },
  };
}

export const createNoticePopup = createCallPopup;
