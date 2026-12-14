import { describe, expect, it } from "vitest";
import { liveNotice, liveNotices } from "../src/components/LiveNotice.tsx";
import type { NativeNotificationAction } from "../src/types.ts";

const hangup: NativeNotificationAction = { id: "hangup", label: "挂断", style: "danger", type: "invoke", invoke: { nodeId: "n", pluginId: "p", tool: "t" } };

describe("liveNotice", () => {
  it("picks the first ongoing notice that declares actions, from any plugin", () => {
    const notices = [
      { id: "plain", title: "no actions", ongoing: true },
      { id: "gone", title: "dismissed", ongoing: true, dismissed: true, actions: [hangup] },
      { id: "old", title: "expired", ongoing: true, expiresAt: Date.now() - 1, actions: [hangup] },
      { id: "live", title: "来电：张三", body: "plugin text", nodeId: "n", ongoing: true, actions: [hangup] },
    ];
    expect(liveNotice(notices)).toEqual({ id: "live", title: "来电：张三", body: "plugin text", nodeId: "n", actions: [hangup] });
    expect(liveNotice(notices, "old")).toBeUndefined();
    expect(liveNotice([{ id: "done", title: "x", actions: [hangup] }])).toBeUndefined();
  });
  it("keeps every live notice so they can stack", () => {
    const notices = [
      { id: "a", title: "来电", ongoing: true, actions: [hangup] },
      { id: "plain", title: "no actions", ongoing: true },
      { id: "b", title: "扫描", ongoing: true, actions: [hangup] },
    ];
    expect(liveNotices(notices).map(n => n.id)).toEqual(["a", "b"]);
  });
});
