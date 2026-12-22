import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import type { BrowserWindow, BrowserWindowConstructorOptions } from "electron";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";

const origin = "https://alter.example", appUrl = origin + "/app";
const startUrl = origin + "/api/feishu/oauth/start";
const provider = "https://accounts.feishu.cn";
const authorize = provider + "/authorize";
const link = "https://example.org/guide";
const windows: TestWindow[] = [];
const openExternal = vi.fn(async (_url: string) => {});

class TestContents extends EventEmitter {
  url = "";
  session = {};
  reload = vi.fn();
  stop = vi.fn();
  windowOpen?: (details: { url: string }) => { action: string };
  isDestroyed() { return false; }
  getURL() { return this.url; }
  setWindowOpenHandler(handler: TestContents["windowOpen"]) { this.windowOpen = handler; }
  navigate(event: string, url: string, isMainFrame = true) {
    const preventDefault = vi.fn();
    this.emit(event, { url, preventDefault, isMainFrame, isSameDocument: false });
    return preventDefault;
  }
  commit(url: string, status = 200) {
    this.url = url;
    this.emit("did-navigate", {}, url, status);
  }
}

class TestWindow extends EventEmitter {
  webContents = new TestContents();
  destroyed = false;
  loadURL = vi.fn(async (_url: string) => {});
  focus = vi.fn();
  readonly options: BrowserWindowConstructorOptions;
  constructor(options: BrowserWindowConstructorOptions = {}) { super(); this.options = options; windows.push(this); }
  isDestroyed() { return this.destroyed; }
  close() { this.destroyed = true; this.emit("closed"); }
}

let keepAlterInWindow: typeof import("../src/navigation.ts").keepAlterInWindow;
beforeAll(async () => {
  vi.doMock("electron", () => ({ BrowserWindow: TestWindow, shell: { openExternal } }));
  ({ keepAlterInWindow } = await import("../src/navigation.ts"));
});
beforeEach(() => { windows.length = 0; openExternal.mockClear(); });

function setup() {
  const win = new TestWindow();
  win.webContents.url = appUrl;
  keepAlterInWindow(win as unknown as BrowserWindow, origin);
  return { win, page: win.webContents };
}

it("keeps main-frame links in Alter or opens the system browser once", async () => {
  const { page } = setup();
  page.navigate("did-start-navigation", startUrl);
  expect(page.navigate("will-navigate", startUrl)).not.toHaveBeenCalled();
  expect(page.navigate("will-redirect", link, false)).not.toHaveBeenCalled();
  page.navigate("did-start-navigation", link);
  expect(page.navigate("will-navigate", link)).toHaveBeenCalledOnce();
  await setImmediate();
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(link);
  expect(page.stop).not.toHaveBeenCalled();
  expect(page.windowOpen!({ url: link })).toEqual({ action: "deny" });
  expect(openExternal).toHaveBeenCalledTimes(2);
  expect(windows).toHaveLength(1);
});

it("stops external navigation even when will-navigate is skipped", async () => {
  const { page } = setup();
  page.navigate("did-start-navigation", link, false);
  await setImmediate();
  expect(page.stop).not.toHaveBeenCalled();
  page.navigate("did-start-navigation", link);
  await setImmediate();
  expect(page.stop).toHaveBeenCalledOnce();
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(link);
});

it("replays the original URL in a shared-session child and reloads after the callback navigation", () => {
  const { win, page } = setup();
  page.navigate("did-start-navigation", startUrl);
  expect(page.navigate("will-redirect", origin + "/oauth/continue")).not.toHaveBeenCalled();
  expect(page.navigate("will-redirect", authorize)).toHaveBeenCalledOnce();
  expect(windows).toHaveLength(2);
  const auth = windows[1]!;
  expect(auth.options).toMatchObject({ parent: win, webPreferences: { sandbox: true } });
  expect(auth.options.webPreferences?.session).toBe(page.session);
  expect(auth.loadURL).toHaveBeenCalledExactlyOnceWith(startUrl);
  auth.webContents.commit(startUrl);
  expect(auth.isDestroyed()).toBe(false);
  expect(auth.webContents.navigate("will-redirect", authorize)).not.toHaveBeenCalled();
  auth.webContents.commit(authorize);
  expect(auth.webContents.navigate("will-navigate", provider + "/login")).not.toHaveBeenCalled();
  expect(auth.webContents.navigate("will-navigate", link)).toHaveBeenCalledOnce();
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(link);
  const callback = origin + "/api/feishu/oauth/callback?code=example";
  expect(auth.webContents.navigate("will-redirect", callback)).not.toHaveBeenCalled();
  expect(page.reload).not.toHaveBeenCalled();
  auth.webContents.commit(callback, 400);
  expect(auth.isDestroyed()).toBe(false);
  auth.webContents.commit(appUrl);
  expect(auth.isDestroyed()).toBe(true);
  expect(page.reload).toHaveBeenCalledOnce();
});

it("allows cancellation without reloading and closes an open child with its parent", () => {
  const { win, page } = setup();
  page.navigate("did-start-navigation", startUrl);
  page.navigate("will-redirect", authorize);
  windows[1]!.close();
  expect(page.reload).not.toHaveBeenCalled();
  page.navigate("did-start-navigation", startUrl);
  page.navigate("will-redirect", authorize);
  win.close();
  expect(windows[2]!.isDestroyed()).toBe(true);
  expect(page.reload).not.toHaveBeenCalled();
});
