import { describe, expect, it } from "vitest";
import { initialState, mergeOlder, reduce, userPending } from "../src/store.ts";
import type { PermissionRequest, TimelineItem } from "../src/types.ts";

const item = (id: string, at: number, kind: TimelineItem["kind"] = "assistant"): TimelineItem => ({ id, kind, text: id, at });

describe("reduce", () => {
  it("replaces the streaming draft with the settled item of the same id", () => {
    let state = reduce(initialState, { type: "delta", id: "a", text: "Hel" });
    state = reduce(state, { type: "delta", id: "a", text: "Hello" });
    expect(state.draft).toEqual({ id: "a", text: "Hello" });
    state = reduce(state, { type: "timeline", item: item("a", 2) });
    expect(state.draft).toBeNull();
    expect(state.timeline.map(i => i.id)).toEqual(["a"]);
  });

  it("ignores a late delta for an answer that already settled", () => {
    let state = reduce(initialState, { type: "timeline", item: item("a", 2) });
    state = reduce(state, { type: "delta", id: "a", text: "stale" });
    expect(state.draft).toBeNull();
  });

  it("upserts by id and keeps the timeline in time order", () => {
    let state = reduce(initialState, { type: "timeline", item: item("b", 20) });
    state = reduce(state, { type: "timeline", item: item("a", 10) });
    state = reduce(state, { type: "timeline", item: { ...item("b", 20), text: "edited" } });
    expect(state.timeline.map(i => [i.id, i.text])).toEqual([["a", "a"], ["b", "edited"]]);
  });

  it("rebuilds from a snapshot after reconnecting", () => {
    let state = reduce(initialState, { type: "delta", id: "x", text: "partial" });
    state = reduce(state, { type: "snapshot", snapshot: {
      timeline: [item("2", 2)], tasks: [], pending: [], ledger: [], leases: [], busy: false, more: { timeline: "older" },
    } });
    expect(state.more).toEqual({ timeline: "older" });
    state = reduce(state, { type: "delta", id: "y", text: "partial" });
    state = reduce(state, { type: "snapshot", snapshot: {
      timeline: [item("1", 1)], tasks: [], pending: [], ledger: [], leases: [], busy: false,
    } });
    expect(state.draft).toBeNull();
    expect(state.timeline).toEqual([item("1", 1)]);
    expect(state.more).toBeUndefined();
  });

  it("drops the draft when the main session stops", () => {
    let state = reduce(initialState, { type: "delta", id: "x", text: "partial" });
    state = reduce(state, { type: "busy", busy: false });
    expect(state.draft).toBeNull();
  });

  it("counts only requests the user must answer", () => {
    const request = (id: string, audience: PermissionRequest["audience"]): PermissionRequest =>
      ({ id, taskId: "t", audience, source: "tool", scope: "task", capability: "outbox", tool: "outbox_send", arguments: {}, reason: "", expiresAt: 0 });
    expect(userPending({ pending: [request("1", "user"), request("2", "main")] }).map(r => r.id)).toEqual(["1"]);
  });

  it("stores pushed node lists including node plugins", () => {
    const state = reduce(initialState, { type: "nodes", nodes: [{
      id: "n1", name: "Mac", platform: "darwin", online: true, createdAt: 1, lastSeen: 2,
      roots: ["/tmp"], harnesses: [{ id: "codex", state: "ready", available: true }],
      plugins: [{ id: "hit", name: "HIT", enabled: true, state: "ok", tools: [], capabilityId: "hit-n1" }],
    }] });
    expect(state.nodes).toHaveLength(1);
    expect(state.nodes?.[0]?.plugins?.[0]?.capabilityId).toBe("hit-n1");
  });
});

describe("mergeOlder", () => {
  it("merges a descending page into chronological order and keeps the current item for overlapping IDs", () => {
    const current = [item("current", 30), { ...item("overlap", 20), text: "latest" }];
    const older = [item("overlap", 20), item("middle", 10), item("old", 5)];
    const merged = mergeOlder(current, older);
    expect(merged).toEqual([older[2], older[1], current[1], current[0]]);
    expect(mergeOlder(merged, older)).toEqual(merged);
    expect(current.map(row => row.at)).toEqual([30, 20]);
    expect(older.map(row => row.at)).toEqual([20, 10, 5]);
  });

  it("keeps distinct ledger rows for the same task and timestamp", () => {
    const first = { taskId: "main", at: 20, summary: "first", refs: [] };
    const second = { ...first, summary: "second" };
    expect(mergeOlder([second], [first, { ...second }])).toEqual([first, second]);
  });
});

describe("agenda", () => {
  it("stays null until the calendar loads, and later pushes replace it", () => {
    expect(initialState.agenda).toBeNull();
    const first = reduce(initialState, { type: "agenda", agenda: { timeZone: "Asia/Shanghai", events: [] } });
    const event = { id: "evt_1", title: "周会", start: 1, end: 2, allDay: false };
    const next = reduce(first, { type: "agenda", agenda: { timeZone: "Asia/Shanghai", events: [event] } });
    expect(next.agenda?.events).toEqual([event]);
    expect(reduce(next, { type: "snapshot", snapshot: { timeline: [], tasks: [], pending: [], ledger: [], leases: [], busy: false } }).agenda).toBe(next.agenda);
  });
});

describe("remaining", () => {
  it("rounds up and switches to hours from two hours", async () => {
    const { remaining } = await import("../src/format.ts");
    expect(remaining(1)).toEqual({ n: 1, unit: "m" });
    expect(remaining(-5)).toEqual({ n: 1, unit: "m" });
    expect(remaining(119 * 60_000)).toEqual({ n: 119, unit: "m" });
    expect(remaining(24 * 3_600_000)).toEqual({ n: 24, unit: "h" });
  });
});
