import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";

it.for([true, false])("keeps call snapshots independent of system notification support (%s)", async (supported, { onTestFinished }) => {
  vi.resetModules();
  const notices: EventEmitter[] = [];
  class Notification extends EventEmitter {
    static isSupported() { return supported; }
    show() { notices.push(this); }
    close() {}
  }
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
  const response = new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  vi.doMock("electron", () => ({
    Notification, session: { defaultSession: { cookies: new EventEmitter() } }, net: { fetch: async () => response },
  }));
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const { listenPhone } = await import("../src/phone.ts");
  const change = vi.fn(), calls = vi.fn();
  const feed = listenPhone(() => "https://example.org", vi.fn(), change, { sync: calls, reset: vi.fn() });
  onTestFinished(() => { feed.stop(); stream.close(); error.mockRestore(); vi.doUnmock("electron"); });
  expect(feed.status()).toBe(supported ? "unknown" : "unavailable");
  const data = JSON.stringify([{ id: "1", source: "node-phone-a", ongoing: true, title: "call", at: Date.now() }]);
  const frame = new TextEncoder().encode(`event: phone\ndata: ${data}\n\n`);
  stream.enqueue(frame);
  await vi.waitFor(() => expect(calls).toHaveBeenLastCalledWith(JSON.parse(data)));
  if (!supported) {
    expect(notices).toHaveLength(0);
    return;
  }
  expect(notices).toHaveLength(1);
  notices[0]!.emit("failed", {}, "denied");
  expect(error).toHaveBeenCalledWith("系统通知发送失败", "denied");
  expect(feed.status()).toBe("unavailable");
  notices[0]!.emit("show");
  stream.enqueue(frame);
  await vi.waitFor(() => expect(notices).toHaveLength(2));
  notices[1]!.emit("show");
  expect(feed.status()).toBe("available");
  expect(change.mock.calls).toEqual([["unavailable"], ["available"]]);
});

it("waits for an authenticated snapshot and resets the popup across cookie changes", async ({ onTestFinished }) => {
  vi.resetModules();
  const cookies = new EventEmitter();
  const snapshot = () => new Response("event: phone\ndata: []\n\n", { headers: { "Content-Type": "text/event-stream" } });
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(snapshot());
  vi.doMock("electron", () => ({
    Notification: { isSupported: () => false }, session: { defaultSession: { cookies } }, net: { fetch },
  }));
  const { listenPhone } = await import("../src/phone.ts");
  const popup = { sync: vi.fn(), reset: vi.fn() };
  const feed = listenPhone(() => "https://example.org", vi.fn(), vi.fn(), popup);
  onTestFinished(() => { feed.stop(); vi.doUnmock("electron"); });
  await vi.waitFor(() => expect(popup.reset).toHaveBeenCalledTimes(2));
  expect(popup.sync).not.toHaveBeenCalled();
  cookies.emit("changed", {}, { name: "alter_gw_4300" });
  await vi.waitFor(() => expect(popup.sync).toHaveBeenCalledWith([]));
  popup.reset.mockClear();
  cookies.emit("changed", {}, { name: "alter_session_4300" });
  expect(popup.reset).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(popup.sync).toHaveBeenCalledTimes(2));
});
