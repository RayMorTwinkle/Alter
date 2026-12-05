import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { launchAgent, loadOptions, saveOptions, startNode } from "../src/helper.ts";

const launchctl = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return { ...actual, execFile: Object.assign(vi.fn(), { [promisify.custom]: launchctl }) };
});

const helper = { label: "org.alter.node", program: "/Applications/Alter.app/Contents/MacOS/Alter",
  script: "/Applications/Alter.app/Contents/Resources/alter-node.mjs", searchPath: "/usr/bin:/bin" };

describe("launchAgent", () => {
  it("runs the app binary as Node and restarts only after an unclean exit", () => {
    const pathPrefix = "/Users/me/Library/Application Support/Alter/tools/bin";
    const plist = launchAgent({ ...helper, pathPrefix, searchPath: `${pathPrefix}:/usr/bin:/bin` }, { autostart: true, keepAlive: true });
    expect(plist).toContain("<key>ELECTRON_RUN_AS_NODE</key><string>1</string>");
    expect(plist).toContain(`<string>${helper.program}</string><string>${helper.script}</string><string>run</string>`);
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>");
    expect(plist).toContain(`<key>PATH</key><string>${pathPrefix}:/usr/bin:/bin</string>`);
    expect(plist).toContain(`<key>ALTER_NODE_PATH_PREFIX</key><string>${pathPrefix}</string>`);
  });

  it("omits keepalive and login start when switched off, and escapes paths", () => {
    const plist = launchAgent({ ...helper, script: "/tmp/a&b<c>.mjs", nodeHome: "/tmp/home" }, { autostart: false, keepAlive: false });
    expect(plist).toContain("<key>RunAtLoad</key><false/>");
    expect(plist).not.toContain("KeepAlive");
    expect(plist).toContain("/tmp/a&amp;b&lt;c&gt;.mjs");
    expect(plist).toContain("<key>ALTER_NODE_HOME</key><string>/tmp/home</string>");
  });
});

describe("options", () => {
  it("default to on and round-trip", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "alter-desktop-"));
    expect(loadOptions(dir)).toEqual({ autostart: true, keepAlive: true });
    saveOptions(dir, { autostart: false, keepAlive: true });
    expect(loadOptions(dir)).toEqual({ autostart: false, keepAlive: true });
  });
});

it.skipIf(process.platform === "win32")("uses kickstart -k to refresh an already loaded helper", async ({ onTestFinished }) => {
  const home = mkdtempSync(path.join(tmpdir(), "alter-desktop-"));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
  vi.stubEnv("HOME", home);
  let loaded = false;
  launchctl.mockImplementation(async (_program, [verb]) => {
    if (verb === "print" && !loaded) throw new Error("Service not loaded");
    if (verb === "bootstrap") loaded = true;
    return { stdout: "pid = 123", stderr: "" };
  });

  const options = { autostart: false, keepAlive: false };
  await startNode(helper, options);
  await startNode(helper, options, true);
  const target = `gui/${process.getuid!()}/${helper.label}`;
  expect(launchctl.mock.calls.filter(([, args]) => args[0] === "kickstart")).toEqual([
    ["/bin/launchctl", ["kickstart", target]], ["/bin/launchctl", ["kickstart", "-k", target]],
  ]);
});
