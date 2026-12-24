import { EventEmitter } from "node:events";
import type { BrowserWindowConstructorOptions, WebContents } from "electron";
import { afterEach, expect, it, vi } from "vitest";
import { createNoticePopup } from "../src/call-popup.ts";

const windows: TestWindow[] = [];
class TestWindow extends EventEmitter {
  readonly options: BrowserWindowConstructorOptions;
  constructor(options: BrowserWindowConstructorOptions) { super(); this.options = options; windows.push(this); }
  webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
  loaded = Promise.withResolvers<void>();
  loadURL = vi.fn((url: string) => url.startsWith("data:") ? Promise.resolve() : this.loaded.promise);
  setBackgroundColor = vi.fn();
  isVisible = () => true;
  setAlwaysOnTop = vi.fn();
  setVisibleOnAllWorkspaces = vi.fn();
  showInactive = vi.fn();
  hide = vi.fn();
  setPosition = vi.fn();
  destroy = vi.fn(() => { this.emit("closed"); });
  isDestroyed() { return this.destroy.mock.calls.length > 0; }
}
vi.mock("electron", () => ({
  get BrowserWindow() { return TestWindow; },
  screen: { getCursorScreenPoint: () => ({ x: -200, y: 80 }),
    getDisplayNearestPoint: () => ({ workArea: { x: -1440, y: 0, width: 1440, height: 900 } }),
    getPrimaryDisplay: () => ({ workArea: { x: 10, y: 30, width: 1440, height: 900 } }) },
}));

function fixture() {
  vi.useFakeTimers();
  const preferences = { sandbox: true, preload: "/preload.cjs" };
  const popup = createNoticePopup(() => "https://example.org", preferences);
  const call = { source: "demo", actions: [{ type: "invoke" as const, id: "open", label: "打开", invoke: { nodeId: "n", pluginId: "demo", tool: "open" } }], id: "a/b ?&", title: "call", at: Date.now(), ongoing: true };
  return { popup, call, preferences };
}

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); windows.length = 0; });

it("preloads once and reuses the hidden panel across calls and title changes", async () => {
  const { popup, call, preferences } = fixture();
  popup.sync([]);
  const win = windows[0]!;
  expect(win.options).toMatchObject({ width: 380, height: 168, frame: false, show: false,
    skipTaskbar: true, acceptFirstMouse: true, webPreferences: preferences });
  expect(win.loadURL).toHaveBeenCalledWith("https://example.org/app?popup=call");
  win.loaded.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(win.showInactive).not.toHaveBeenCalled();
  popup.close();
  popup.sync([call]);
  if (process.platform === "win32") expect(win.setPosition).toHaveBeenCalledWith(-396, 16);
  else expect(win.setPosition).toHaveBeenCalledWith(1054, 46);
  expect(win.showInactive).toHaveBeenCalledOnce();
  popup.sync([{ ...call, title: "已静音" }]);
  expect(win.showInactive).toHaveBeenCalledOnce();
  popup.sync([]);
  expect(win.hide).toHaveBeenCalledTimes(2);
  popup.close();
  popup.sync([{ ...call, id: "next" }]);
  expect(win.showInactive).toHaveBeenCalledTimes(2);
  expect(win.loadURL).toHaveBeenCalledOnce();
  expect(win.destroy).not.toHaveBeenCalled();
  expect(windows).toHaveLength(1);
});

it("invalidates old sessions and ignores late loads after switching accounts", async () => {
  const { popup, call } = fixture();
  popup.sync([call]);
  const old = windows[0]!;
  popup.reset();
  expect(old.destroy).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(130_000);
  expect(windows).toHaveLength(1);
  popup.sync([]);
  old.loaded.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(old.showInactive).toHaveBeenCalledOnce();
  const next = windows[1]!;
  expect(next.loadURL).toHaveBeenCalledWith("https://example.org/app?popup=call");
  expect(popup.owns(old.webContents as unknown as WebContents)).toBe(false);
  expect(popup.owns(next.webContents as unknown as WebContents)).toBe(true);
});

it("falls back when preload is pending or destroyed and re-arms after a cold call", async () => {
  const { popup, call } = fixture();
  popup.sync([]);
  popup.sync([call]);
  const [pending, cold] = windows;
  expect(pending!.destroy).toHaveBeenCalledOnce();
  expect(cold!.showInactive).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(0);
  expect(cold!.loadURL).toHaveBeenCalledWith("https://example.org/app?popup=call&id=a%2Fb%20%3F%26");
  popup.sync([]);
  expect(cold!.loadURL).toHaveBeenLastCalledWith("https://example.org/app?popup=call");
  pending!.loaded.resolve();
  cold!.loaded.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(pending!.showInactive).not.toHaveBeenCalled();
  expect(cold!.showInactive).toHaveBeenCalledOnce();
  cold!.destroy();
  popup.sync([call]);
  expect(windows[2]!.showInactive).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(0);
  expect(windows[2]!.loadURL).toHaveBeenCalledWith("https://example.org/app?popup=call&id=a%2Fb%20%3F%26");
});

it("keeps a single panel and ignores late loads when switching cold calls", async () => {
  const { popup, call, preferences } = fixture();
  popup.sync([call]);
  const first = windows[0]!;
  expect(first.options).toMatchObject({ width: 380, height: 168, frame: false,
    show: false, skipTaskbar: true, acceptFirstMouse: true, webPreferences: preferences });
  expect(first.setAlwaysOnTop).toHaveBeenCalledWith(true, "floating");
  if (process.platform === "darwin") expect(first.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, expect.objectContaining({ visibleOnFullScreen: true }));
  else expect(first.setVisibleOnAllWorkspaces).not.toHaveBeenCalled();
  expect(first.showInactive).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(0);
  expect(first.loadURL).toHaveBeenCalledWith("https://example.org/app?popup=call&id=a%2Fb%20%3F%26");
  const newer = { ...call, id: "b", at: call.at + 1 };
  popup.sync([call, newer]);
  popup.sync([newer, call]);
  expect(windows).toHaveLength(2);
  expect(first.destroy).toHaveBeenCalledOnce();
  const second = windows[1]!;
  expect(popup.owns(first.webContents as unknown as WebContents)).toBe(false);
  expect(popup.owns(second.webContents as unknown as WebContents)).toBe(true);
  first.loaded.resolve();
  second.loaded.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(first.showInactive).toHaveBeenCalledOnce();
  expect(second.showInactive).toHaveBeenCalledOnce();
  popup.sync([]);
  expect(second.hide).toHaveBeenCalledOnce();
});

it("requires actions and respects manual dismissal", async () => {
  const { popup, call } = fixture();
  popup.sync([{ ...call, actions: [] }, { ...call, ongoing: false }, { ...call, expiresAt: call.at }]);
  windows[0]!.loaded.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(windows[0]!.showInactive).not.toHaveBeenCalled();
  popup.sync([call]);
  popup.close();
  popup.sync([{ ...call, title: "已静音" }]);
  expect(windows).toHaveLength(1);
  expect(windows[0]!.showInactive).toHaveBeenCalledOnce();
  expect(windows[0]!.hide).toHaveBeenCalled();
  popup.sync([]);
  popup.sync([call]);
  expect(windows[0]!.showInactive).toHaveBeenCalledTimes(2);
  windows[0]!.hide.mockClear();
  popup.sync([{ ...call, ongoing: false }]);
  expect(windows[0]!.hide).toHaveBeenCalledOnce();
});

it("extends the deadline without reloading, then falls back to a still-ringing call", async () => {
  const { popup, call } = fixture();
  popup.sync([]);
  windows[0]!.loaded.resolve();
  await vi.advanceTimersByTimeAsync(0);
  const other = { ...call, id: "previous", at: call.at - 1, expiresAt: call.at + 3000 };
  popup.sync([other, { ...call, expiresAt: call.at + 1000 }]);
  popup.sync([other, { ...call, title: "已静音", expiresAt: call.at + 2000 }]);
  vi.advanceTimersByTime(1500);
  expect(windows).toHaveLength(1);
  expect(windows[0]!.loadURL).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(500);
  expect(windows[0]!.showInactive).toHaveBeenCalledTimes(2);
  expect(windows[0]!.hide).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1000);
  expect(windows[0]!.hide).toHaveBeenCalledOnce();
  expect(windows[0]!.loadURL).toHaveBeenCalledOnce();
  expect(windows).toHaveLength(1);
});

it("triggers the floating popup for any ongoing notification that declares actions", async () => {
  const { popup } = fixture();
  popup.sync([]);
  windows[0]!.loaded.resolve();
  await vi.advanceTimersByTimeAsync(0);
  popup.sync([{
    id: "wx-voice-1", source: "node-wechat-1", nodeId: "node-1",
    title: "微信语音通话：张三", at: Date.now(), ongoing: true,
    actions: [
      { id: "accept", label: "接听", style: "primary", type: "invoke", invoke: { nodeId: "node-1", pluginId: "wechat", tool: "wechat_accept" } },
      { id: "decline", label: "挂断", style: "danger", type: "invoke", invoke: { nodeId: "node-1", pluginId: "wechat", tool: "wechat_decline" } },
    ],
  }]);
  expect(windows[0]!.showInactive).toHaveBeenCalledOnce();
  popup.sync([]);
  expect(windows[0]!.hide).toHaveBeenCalledOnce();
});

it("keeps a stalled or failed call visible without recreating it on repeated sync", async () => {
  const { popup, call } = fixture();
  popup.sync([call]);
  const win = windows[0]!;
  expect(win.setBackgroundColor).toHaveBeenCalledWith("#f6f6f6");
  expect(win.showInactive).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(3100);
  popup.sync([call]);
  expect(windows).toHaveLength(1);
  expect(win.hide).not.toHaveBeenCalled();
  win.loaded.reject(new Error("offline"));
  await vi.advanceTimersByTimeAsync(0);
  expect(win.loadURL).toHaveBeenLastCalledWith(expect.stringMatching(/^data:/));
  expect(win.destroy).not.toHaveBeenCalled();
  win.destroy();
  popup.sync([call]);
  expect(windows[1]!.showInactive).toHaveBeenCalledOnce();
});

it("holds the cold document across withdrawal and a manual hide until hang-up", async () => {
  const { popup, call, preferences } = fixture();
  popup.sync([call]);
  await vi.advanceTimersByTimeAsync(0);
  const win = windows[0]!;
  expect(win.options).toMatchObject({ focusable: true, webPreferences: { backgroundThrottling: false } });
  expect(preferences).not.toHaveProperty("backgroundThrottling");
  popup.hold(true);
  popup.sync([]);
  popup.sync([]);
  expect(win.hide).not.toHaveBeenCalled();
  expect(win.showInactive).toHaveBeenCalledOnce();
  popup.close();
  expect(win.hide).toHaveBeenCalledOnce();
  popup.sync([]);
  expect(win.loadURL).toHaveBeenCalledTimes(2);
  expect(win.destroy).not.toHaveBeenCalled();
  popup.hold(false);
  expect(win.loadURL).toHaveBeenLastCalledWith("https://example.org/app?popup=call");
});

it("defers replacement while held and drops the hold on session reset", () => {
  const { popup, call } = fixture();
  popup.sync([call]);
  popup.hold(true);
  popup.sync([{ ...call, id: "next" }]);
  expect(windows[0]!.destroy).not.toHaveBeenCalled();
  popup.hold(false);
  expect(windows[1]!.showInactive).toHaveBeenCalledOnce();
  popup.hold(true);
  popup.reset();
  expect(windows[1]!.destroy).toHaveBeenCalledOnce();
  popup.sync([call]);
  popup.sync([]);
  expect(windows[2]!.hide).toHaveBeenCalledOnce();
});

it("rechecks expiry on release and keeps a still-ringing panel", async () => {
  const { popup, call } = fixture();
  popup.sync([]);
  const win = windows[0]!;
  win.loaded.resolve();
  await vi.advanceTimersByTimeAsync(0);
  popup.sync([{ ...call, expiresAt: call.at + 120_000 }]);
  popup.hold(true);
  popup.hold(false);
  popup.hold(true);
  vi.advanceTimersByTime(121000);
  expect(win.hide).not.toHaveBeenCalled();
  popup.hold(false);
  expect(win.hide).toHaveBeenCalledOnce();
  expect(win.loadURL).toHaveBeenCalledOnce();
});

it("keeps an undated live action until explicit withdrawal", async () => {
  const { popup, call } = fixture();
  popup.sync([call]);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(windows[0]!.hide).not.toHaveBeenCalled();
  popup.sync([]);
  expect(windows[0]!.hide).toHaveBeenCalledOnce();
});
