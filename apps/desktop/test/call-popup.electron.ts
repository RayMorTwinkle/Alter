import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, ipcMain, Notification, session, systemPreferences } from "electron";
import { createNoticePopup } from "../src/call-popup.ts";
import { configureMicrophone } from "../src/microphone.ts";
import { listenNativeNotifications } from "../src/phone.ts";

async function until(check: () => boolean, message: string, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!check()) {
    assert(Date.now() < end, message);
    await delay(25);
  }
}

async function run() {
  await app.whenReady();
  let stream: ServerResponse | undefined;
  const pending: ServerResponse[] = [];
  let slow = true;
  function render(res: ServerResponse) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end("<title>Alter 測試</title><body style='background:#eef;padding:20px'>Alter 測試 · 來電</body>");
  }
  const server = createServer((req, res) => {
    if (req.url === "/api/events?native=1") {
      stream = res;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("event: native\ndata: []\n\n");
    } else if (req.url?.startsWith("/app?popup=call")) {
      if (slow) pending.push(res);
      else render(res);
    } else res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const origin = () => "http://127.0.0.1:" + addr.port;
  const popup = createNoticePopup(origin, { sandbox: true, contextIsolation: true, preload: join(__dirname, "preload.cjs") });
  // Keep the test out of the user’s Notification Center.
  Notification.isSupported = () => false;
  configureMicrophone(session.defaultSession, url => URL.parse(url)?.origin === origin());
  let held = false, withdrawn = false;
  ipcMain.handle("desktop:call-hold", (event, active: boolean) => {
    assert(popup.owns(event.sender) && event.senderFrame === event.sender.mainFrame);
    popup.hold(active);
    held = active;
  });
  const feed = listenNativeNotifications(origin, () => {}, () => {}, {
    reset: popup.reset,
    sync(items) {
      popup.sync(items);
      withdrawn = items.length === 0;
    },
  });
  const panel = () => BrowserWindow.getAllWindows().find(win => popup.owns(win.webContents));
  function send(id?: string) {
    const items = id ? [{ id: "notice-" + id, source: "demo", actions: [{ type: "invoke" as const, id: "open", label: "打开", invoke: { nodeId: "n", pluginId: "demo", tool: "open" } }], ongoing: true, title: "Alter 測試", at: Date.now() }] : [];
    stream!.write("event: native\ndata: " + JSON.stringify(items) + "\n\n");
  }
  try {
    await until(() => pending.length > 0, "missing preload");
    send("cold");
    await until(() => !!panel()?.isVisible(), "slow page blocked popup", 3000);
    const win = panel()!;
    assert(win.isAlwaysOnTop());
    assert.deepEqual(win.getSize(), [380, 168]);
    await until(() => pending.length === 2, "missing targeted request", 10000);
    await delay(500);
    const pixel = (await win.webContents.capturePage()).toBitmap().subarray(0, 4);
    assert.deepEqual([...pixel], [246, 246, 246, 255], "expected opaque placeholder");
    slow = false;
    for (const res of pending) if (!res.destroyed) render(res);
    await until(() => win.webContents.getURL().includes("&id=notice-cold") && !win.webContents.isLoading(), "page never loaded");
    assert(win.isFocusable());
    const evaluate = (js: string) => win.webContents.executeJavaScript(js);
    const blocked = process.platform === "win32" && ["denied", "restricted"].includes(systemPreferences.getMediaAccessStatus("microphone"));
    assert.equal(await evaluate("navigator.permissions.query({name:'microphone'}).then(p => p.state)"), blocked ? "denied" : "granted");
    assert.notEqual(await evaluate("navigator.permissions.query({name:'camera'}).then(p => p.state)"), "granted");
    await evaluate("window.alterDesktop.callPopup.hold(true)");
    await until(() => held, "hold IPC missing");
    send();
    await until(() => withdrawn, "missing withdrawal");
    assert(win.isVisible() && !win.webContents.isLoading());
    await evaluate("window.alterDesktop.callPopup.hold(false)");
    await until(() => !win.isVisible(), "cold popup stayed visible");
    await until(() => win.webContents.getURL() === origin() + "/app?popup=call" && !win.webContents.isLoading(), "missing warm page");
    send("warm");
    await until(() => win.isVisible(), "warm popup stayed hidden");
    await delay(400);
    send();
    await until(() => !win.isVisible(), "warm popup stayed visible");
  } finally {
    feed.stop();
    server.close();
    server.closeAllConnections();
    await delay(100);
  }
}
app.on("window-all-closed", () => {});
app.on("browser-window-created", (_, win) => {
  win.setTitle("Alter 測試");
  win.on("page-title-updated", event => event.preventDefault());
});
run().then(() => { console.log("Alter 測試 passed"); app.quit(); }, error => { console.error(error); app.exit(1); });
