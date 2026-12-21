import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished, test, vi } from "vitest";
import { loginLimiter, openAccounts } from "../src/accounts.ts";
import { defaultQuota } from "../src/main.ts";

test("one-use invites, expiry, revocation and durable sessions without instance ports", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-accounts-"));
  const path = join(dir, "accounts.sqlite");
  let db = await openAccounts(path, 10000, "admin", "password");
  try {
    const admin = db.users()[0]!;
    db.setMode((await db.login("admin", "password")).token, { mode: "multi", acceptDisclaimer: true });
    const inputs = { username: "room_1", password: "abcdefgh" };
    const code = db.invite(admin.id).code;
    await expect(db.register({ ...inputs, username: "a!", invite: code })).rejects.toThrow(/username/);
    await expect(db.register({ ...inputs, password: "short", invite: code })).rejects.toThrow(/Password/);
    const uses = await Promise.allSettled(["one", "two"].map(username => db.register({ ...inputs, username, invite: code })));
    expect(uses.filter(r => r.status === "fulfilled")).toHaveLength(1);
    await expect(db.register({ ...inputs, invite: code })).rejects.toThrow(/invite/);
    const other = db.invite(admin.id).code;
    db.revoke(String(other));
    await expect(db.register({ ...inputs, invite: other })).rejects.toThrow(/invite/);
    const expired = String(db.invite(admin.id).code);
    const sql = new DatabaseSync(path);
    try { sql.prepare("UPDATE invites SET expiresAt=0 WHERE code=?").run(expired); } finally { sql.close(); }
    await expect(db.register({ ...inputs, invite: expired })).rejects.toThrow(/invite/);
    const user = await db.register({ ...inputs, invite: db.invite(admin.id).code });
    expect(admin.planId).toBeNull();
    expect(db.effectivePlan(user.planId).stages[0]?.limit).toBe(10_000_000);
    expect(user).toMatchObject({ port: null, brain: "none" });
    const { token } = await db.login(inputs.username, inputs.password);
    db.close();
    db = await openAccounts(path, 20000, "ignored", undefined, [], null);
    expect(db.sessionUser(token)).toMatchObject({ id: user.id, port: null, brain: "none", lastLoginAt: expect.any(Number), planId: null });
    const newcomer = await db.register({ ...inputs, username: "newcomer", invite: db.invite(admin.id).code });
    expect(db.settings()).toEqual({ registration: "open", defaultPlanId: "monthly-10m" });
    expect(db.effectivePlan(newcomer.planId).stages[0]?.limit).toBe(10_000_000);
    const stored = new DatabaseSync(path);
    try {
      expect(stored.prepare("SELECT tokenHash FROM sessions").get()?.tokenHash).not.toBe(token);
      expect(stored.prepare("SELECT passwordHash FROM users WHERE id=?").get(user.id)?.passwordHash).not.toContain(inputs.password);
      stored.exec("UPDATE sessions SET expiresAt=0");
      expect(db.sessionUser(token)).toBeUndefined();
    } finally { stored.close(); }
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("named invites admit up to their slot count", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-accounts-"));
  const path = join(dir, "accounts.sqlite");
  const db = await openAccounts(path, 10000, "admin", "password", [], 500);
  try {
    const admin = db.primaryAdmin()!;
    db.setMode((await db.login("admin", "password")).token, { mode: "multi", acceptDisclaimer: true });
    const inputs = { password: "abcdefgh" };
    expect(() => db.invite(admin.id, 7, "no way")).toThrow(/code/);
    expect(() => db.invite(admin.id, 7, "cybhandsome", 0)).toThrow(/uses/);
    db.invite(admin.id, 7, "cybhandsome", 3);
    const uses = await Promise.allSettled(["room1", "room2", "room3", "room4"].map(username => db.register({ ...inputs, username, invite: "cybhandsome" })));
    expect(uses.filter(r => r.status === "fulfilled")).toHaveLength(3);
    expect(uses.flatMap(r => r.status === "fulfilled" ? [r.value.planId] : [])).toEqual([null, null, null]);
    expect(db.invites().find(i => i.code === "cybhandsome")).toMatchObject({ uses: 3, maxUses: 3 });
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("stores a setup code hash and replaces it when the account store reopens", async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "alter-accounts-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const path = join(dir, "accounts.sqlite");
  const readCode = () => /首次设置码：([A-Z2-9]{4}-[A-Z2-9]{4})/.exec(String(log.mock.lastCall?.[0]))![1]!;
  const initial = await openAccounts(path, 10000, "invalid env username");
  const old = readCode();
  initial.close();
  const reopened = await openAccounts(path, 10000, "admin");
  const code = readCode();
  onTestFinished(reopened.close);
  expect(code).not.toBe(old);
  using sql = new DatabaseSync(path);
  expect(sql.prepare("SELECT setupCodeHash FROM gatewaySettings").get()?.setupCodeHash).toMatch(/^[a-f0-9]{64}$/);
  await expect(reopened.setup({ code: old, username: "owner", password: "long-password" })).rejects.toMatchObject({ status: 403 });
  expect((await reopened.setup({ code, username: "owner", password: "long-password" })).user.role).toBe("admin");
  expect(sql.prepare("SELECT setupCodeHash FROM gatewaySettings").get()?.setupCodeHash).toBeNull();
});

test("reads the new account quota from the environment", () => {
  expect(defaultQuota(undefined)).toBe(10_000_000);
  for (const value of ["", " ", "unlimited", " Unlimited "]) expect(defaultQuota(value)).toBeNull();
  expect(defaultQuota("0")).toBe(0);
  expect(defaultQuota(" 1234 ")).toBe(1234);
  for (const value of ["-1", "1.5", "abc"]) expect(() => defaultQuota(value)).toThrow(/ALTER_DEFAULT_TOKEN_QUOTA/);
});

test("rate limits by username and IP independently over a rolling minute", () => {
  let now = 0;
  const attempt = loginLimiter(() => now);
  for (let i = 0; i < 10; i++) { attempt("one", String(i)); attempt(String(i), "same"); }
  expect(() => attempt("one", "new")).toThrow(/Too many/);
  expect(() => attempt("new", "same")).toThrow(/Too many/);
  now = 60_000;
  for (let i = 0; i < 15; i++) attempt("one", "same")();
});
