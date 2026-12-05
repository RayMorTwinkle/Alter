import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { launchAgent, loadOptions, saveOptions } from "../src/helper.ts";

const helper = { label: "org.alter.node", program: "/Applications/Alter.app/Contents/MacOS/Alter",
  script: "/Applications/Alter.app/Contents/Resources/alter-node.mjs", searchPath: "/usr/bin:/bin" };

describe("launchAgent", () => {
  it("runs the app binary as Node and restarts only after an unclean exit", () => {
    const plist = launchAgent(helper, { autostart: true, keepAlive: true });
    expect(plist).toContain("<key>ELECTRON_RUN_AS_NODE</key><string>1</string>");
    expect(plist).toContain(`<string>${helper.program}</string><string>${helper.script}</string><string>run</string>`);
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>");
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
