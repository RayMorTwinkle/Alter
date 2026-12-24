import type { Session } from "electron";
import { afterEach, expect, it, vi } from "vitest";
import { configureMicrophone } from "../src/microphone.ts";

const status = vi.fn(), ask = vi.fn();
vi.mock("electron", () => ({ systemPreferences: {
  getMediaAccessStatus: (...args: unknown[]) => status(...args),
  askForMediaAccess: (...args: unknown[]) => ask(...args),
} }));
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

function fixture() {
  const origin = "https://alter.example", url = origin + "/app?popup=call";
  const getURL = vi.fn(() => url);
  const contents = { getURL, isDestroyed: () => false };
  const setPermissionCheckHandler = vi.fn(), setPermissionRequestHandler = vi.fn();
  configureMicrophone({ setPermissionCheckHandler, setPermissionRequestHandler } as unknown as Session,
    input => URL.parse(input)?.origin === origin);
  const check = (mediaType: string, from = origin) => setPermissionCheckHandler.mock.calls[0]![0](
    contents, "media", from, { isMainFrame: true, mediaType });
  const request = (types: string[], extra = {}, permission = "media") => new Promise<boolean>(resolve =>
    setPermissionRequestHandler.mock.calls[0]![0](contents, permission, resolve,
      { isMainFrame: true, requestingUrl: url, mediaTypes: types, ...extra }));
  return { check, request, getURL };
}

it("rejects non-audio, embedded and foreign requests before any OS prompt", async () => {
  const { check, request } = fixture();
  expect(check("audio")).toBe(true);
  status.mockClear();
  expect(check("audio", "https://alter.example.evil")).toBe(false);
  expect(check("video")).toBe(false);
  expect(check("unknown")).toBe(false);
  for (const types of [[], ["video"], ["audio", "video"]]) expect(await request(types)).toBe(false);
  expect(await request(["audio"], {}, "display-capture")).toBe(false);
  expect(await request(["audio"], { isMainFrame: false })).toBe(false);
  expect(await request(["audio"], { requestingUrl: "https://other.example/" })).toBe(false);
  expect(await request(["audio"], { securityOrigin: "https://other.example" })).toBe(false);
  expect(ask).not.toHaveBeenCalled();
  expect(status).not.toHaveBeenCalled();
});

it("requests macOS microphone access on first use and checks the origin again after the prompt", async ({ onTestFinished }) => {
  const original = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin" });
  onTestFinished(() => { Object.defineProperty(process, "platform", { value: original }); });
  const { request, getURL } = fixture();
  status.mockReturnValue("not-determined");
  ask.mockResolvedValue(true);
  expect(await request(["audio"])).toBe(true);
  expect(ask).toHaveBeenCalledWith("microphone");
  status.mockReturnValue("granted");
  getURL.mockReturnValue("https://alter.example/app");
  expect(await request(["audio"])).toBe(true);
  status.mockReturnValue("denied");
  expect(await request(["audio"])).toBe(false);
  expect(ask).toHaveBeenCalledOnce();
  status.mockReturnValue("not-determined");
  const pending = request(["audio"]);
  getURL.mockReturnValue("https://other.example");
  expect(await pending).toBe(false);
});

it("respects Windows privacy settings without asking for macOS permissions", async ({ onTestFinished }) => {
  const original = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  onTestFinished(() => { Object.defineProperty(process, "platform", { value: original }); });
  const { check, request } = fixture();
  for (const access of ["denied", "restricted", "granted", "not-determined"]) {
    status.mockReturnValue(access);
    const allowed = access === "granted" || access === "not-determined";
    expect(check("audio")).toBe(allowed);
    expect(await request(["audio"])).toBe(allowed);
  }
  expect(ask).not.toHaveBeenCalled();
});
