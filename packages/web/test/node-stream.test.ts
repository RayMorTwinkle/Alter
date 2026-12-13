import { afterEach, expect, it, vi } from "vitest";
import { api, nodeStreamUrl } from "../src/api.ts";

afterEach(() => { vi.unstubAllGlobals(); });

it("connects to the declared stream using the page origin", () => {
  const target = { nodeId: "n", pluginId: "meter", streamId: "sample", codec: "raw" };
  vi.stubGlobal("location", { origin: "https://example.org" });
  expect(nodeStreamUrl(target)).toBe("wss://example.org/api/nodes/n/streams/meter/sample");
  vi.stubGlobal("location", { origin: "http://localhost:1234" });
  expect(nodeStreamUrl(target)).toBe("ws://localhost:1234/api/nodes/n/streams/meter/sample");
});

it("uses plugin RPC for phone tools, serializes text and decodes record pages", async () => {
  const page = { status: "empty", message: "none", items: [] };
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ output: "sent" }))
    .mockResolvedValueOnce(Response.json({ output: JSON.stringify(page) }));
  vi.stubGlobal("fetch", fetch);
  expect(await api.phoneSendSms("n", { number: "123", body: "hello" })).toEqual({ status: "submitted", message: "sent" });
  expect(fetch).toHaveBeenCalledWith("/api/nodes/n/plugins/phone/tools/phone_send_sms",
    expect.objectContaining({ method: "POST", body: JSON.stringify({ number: "123", text: "hello" }) }));
  expect(await api.phoneCalls("n", { limit: 3 })).toEqual(page);
  expect(fetch).toHaveBeenCalledWith("/api/nodes/n/plugins/phone/tools/phone_calls",
    expect.objectContaining({ method: "POST", body: JSON.stringify({ limit: 3 }) }));
});
