import { expect, it, vi } from "vitest";
import { createLifecycle } from "../src/lifecycle.ts";
import { NodeBrowserHub } from "../src/node-browser-hub.ts";

it("waits for configuration and drains rebinding and late registrations in order despite failures", async () => {
  const life = createLifecycle();
  const order: string[] = [];
  life.add(() => { order.push("base"); });
  life.set("binding", () => { order.push("old"); });
  life.beforeShutdown(async () => {
    order.push("config");
    await life.stopNamed("binding");
    life.set("binding", () => { order.push("new"); });
  });
  life.add(async () => {
    await Promise.resolve();
    order.push("consumer");
    life.add(() => { order.push("late"); });
    throw Error("cleanup");
  });
  await expect(life.shutdown(() => { order.push("final"); })).rejects.toThrow(AggregateError);
  expect(order).toEqual(["config", "old", "new", "consumer", "late", "base", "final"]);
});

it("only reads task history for automatic browser ranking", async () => {
  const hub = new NodeBrowserHub();
  const recent = vi.fn(async () => []);
  const node = { id: "a", name: "A", online: true, capabilities: ["browser"] };
  expect(await hub.selectBrowser([node], recent, "A")).toBe(node);
  expect(recent).not.toHaveBeenCalled();
  await hub.selectBrowser([node], recent);
  expect(recent).toHaveBeenCalledOnce();
});
