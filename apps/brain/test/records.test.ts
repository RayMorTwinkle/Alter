import { expect, it } from "vitest";
import { setup } from "./web-fixture.ts";

it("serves private outputs, expires raw data without a plugin and refuses resurrection", async () => {
  const web = await setup();
  const store = web.app.records, path = "/api/records/sample/id";
  expect((await web.read(path)).status).toBe(401);
  await web.login();
  const req = (op: string, data = {}) => store.request("sample", "one", "records." + op, { id: "id", ...data });
  const at = web.app.now() - 15 * 86400000;
  req("create", { kind: "clip", thread: "abc", status: "ready", at, raw: { text: "private" } });
  expect(() => store.request("sample", "two", "records.get", { id: "id" })).toThrow();
  const part = { index: 0, data: "AAA=", last: true, format: "pcm48" };
  req("append", part);
  req("append", part);
  expect(() => req("append", { ...part, data: "AQE=" })).toThrow();
  expect((await (await web.read(path + "/attachment")).arrayBuffer()).byteLength).toBe(46);
  const list = await (await web.read("/api/records?pluginId=sample&kind=clip&thread=abc&from=" + at)).json();
  expect(list).toMatchObject({ rawRetentionDays: 30, items: [{ id: "id", bytes: 2 }] });
  expect(JSON.stringify(list)).not.toContain("private");
  expect(await (await web.read(path)).json()).toMatchObject({ item: { raw: { text: "private" } } });
  const retention = (rawRetentionDays: string | number) => fetch(web.base + "/api/settings", {
    method: "PATCH", headers: { "Content-Type": "application/json", cookie: web.sessionCookie() },
    body: JSON.stringify({ rawRetentionDays }),
  });
  expect((await retention(7)).status).toBe(400);
  expect((await retention("forever")).ok).toBe(true);
  expect(await (await web.read(path)).json()).toMatchObject({ rawRetentionDays: "forever", item: { expired: false } });
  expect((await retention(14)).ok).toBe(true);
  expect(await (await web.read(path)).json()).toMatchObject({ rawRetentionDays: 14, item: { expired: true, raw: {} } });
  expect((await web.read(path + "/attachment")).status).toBe(404);
  expect((await fetch(web.base + path, { method: "DELETE", headers: { "Content-Type": "application/json", cookie: web.sessionCookie() } })).ok).toBe(true);
  expect(req("get")).toBeNull();
  expect(() => req("update", { patch: { status: "again" } })).toThrow();
  expect(() => req("create", { kind: "clip", status: "ready" })).toThrow();
});

it("replays pending jobs and preserves a replacement scheduled during execution", async () => {
  const web = await setup();
  web.app.records.schedule("sample", "wake", "key", 1);
  await web.close();
  const { app } = await web.reopen();
  const job = app.records.due("sample")!;
  app.records.schedule("sample", "wake", "key", 2);
  app.records.settle(job, true);
  expect(app.records.due("sample")?.due).toBe(2);
  app.records.settle(app.records.due("sample")!, true);
  expect(app.records.due("sample")).toBeUndefined();
});
