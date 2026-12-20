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

test("named invites admit up to their slot count, and old databases migrate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-accounts-"));
  const path = join(dir, "accounts.sqlite");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, passwordHash TEXT NOT NULL,
      role TEXT NOT NULL, disabled INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, lastLoginAt INTEGER, port INTEGER UNIQUE);
    CREATE TABLE invites (code TEXT PRIMARY KEY, createdBy TEXT NOT NULL, createdAt INTEGER NOT NULL,
      expiresAt INTEGER NOT NULL, usedBy TEXT, usedAt INTEGER, revoked INTEGER NOT NULL DEFAULT 0);
    INSERT INTO users VALUES ('a','admin','x','admin',0,0,NULL,NULL),
      ('u','old','x','user',0,0,NULL,10000), ('u2','invited','x','user',0,0,NULL,10001);
    INSERT INTO invites VALUES ('spent','a',0,9999999999999,'u',0,0),
      ('spent2','a',0,9999999999999,'u2',0,0), ('fresh','a',0,9999999999999,NULL,NULL,0);`);
  old.close();
  const db = await openAccounts(path, 10000, "admin", undefined, [], 500);
  try {
    expect(db.getMode()).toBe("multi");
    expect(db.find("a")?.planId).toBeNull();
    expect(db.find("u")?.planId).toBeNull();
    expect(db.settings()).toEqual({ registration: "invite", defaultPlanId: "monthly-500" });
    const inputs = { password: "abcdefgh" };
    await expect(db.register({ ...inputs, username: "late" })).rejects.toThrow(/invite/);
    await expect(db.register({ ...inputs, username: "late", invite: "spent" })).rejects.toThrow(/invite/);
    expect(db.invites().find(i => i.code === "fresh")).toMatchObject({ uses: 0, maxUses: 1 });
    expect(() => db.invite("a", 7, "no way")).toThrow(/code/);
    expect(() => db.invite("a", 7, "fresh")).toThrow(/exists/);
    expect(() => db.invite("a", 7, "cybhandsome", 0)).toThrow(/uses/);
    db.invite("a", 7, "cybhandsome", 3);
    const uses = await Promise.allSettled(["room1", "room2", "room3", "room4"].map(username => db.register({ ...inputs, username, invite: "cybhandsome" })));
    expect(uses.filter(r => r.status === "fulfilled")).toHaveLength(3);
    expect(uses.flatMap(r => r.status === "fulfilled" ? [r.value.planId] : [])).toEqual([null, null, null]);
    expect(db.invites().find(i => i.code === "cybhandsome")).toMatchObject({ uses: 3, maxUses: 3 });
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("migrates the two-location brain constraint without changing existing accounts or sessions", async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "alter-accounts-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "accounts.sqlite");
  const accounts = await openAccounts(path, 10000, "admin", "password");
  const admin = accounts.primaryAdmin()!;
  accounts.setMode((await accounts.login("admin", "password")).token, { mode: "multi", acceptDisclaimer: true });
  const first = await accounts.register({ username: "cloud_user", password: "password", invite: accounts.invite(admin.id).code });
  const second = await accounts.register({ username: "local_user", password: "password", invite: accounts.invite(admin.id).code });
  const { token: session } = await accounts.login(first.username, "password");
  accounts.close();
  {
    using old = new DatabaseSync(path);
    old.exec(`ALTER TABLE users DROP COLUMN brain;
      ALTER TABLE users DROP COLUMN brainPrevious;
      ALTER TABLE users ADD COLUMN brain TEXT NOT NULL DEFAULT 'cloud' CHECK(brain IN ('cloud','local'));
      UPDATE users SET port=10000 WHERE username='cloud_user';
      UPDATE users SET brain='local',port=10001,brainTokenHash='saved-hash',brainTrust='saved-trust' WHERE username='local_user';`);
  }
  const migrated = await openAccounts(path, 10000, "admin");
  try {
    expect(migrated.sessionUser(session)).toMatchObject({ id: first.id, brain: "cloud", port: 10000 });
    expect(migrated.find(second.id)).toMatchObject({ brain: "local", port: 10001 });
    expect(migrated.primaryAdmin()).toMatchObject({ brain: "cloud", port: null });
    using db = new DatabaseSync(path);
    expect(db.prepare("SELECT brainTokenHash,brainTrust FROM users WHERE id=?").get(second.id))
      .toEqual({ brainTokenHash: "saved-hash", brainTrust: "saved-trust" });
    expect(await migrated.register({ username: "new_user", password: "password", invite: migrated.invite(admin.id).code }))
      .toMatchObject({ brain: "none", port: null });
  } finally { migrated.close(); }
});

test.each([
  { legacy: "admin only", extra: "", mode: "single" },
  { legacy: "another user", extra: "INSERT INTO users(id,username,passwordHash,role,createdAt) VALUES('u','other','x','user',0)", mode: "multi" },
  { legacy: "revoked invite", extra: "INSERT INTO invites(code,createdBy,createdAt,expiresAt,revoked) SELECT 'old',id,0,0,1 FROM users", mode: "multi" },
])("migrates $legacy to $mode and preserves later mode changes", async ({ extra, mode }) => {
  const dir = await mkdtemp(join(tmpdir(), "alter-accounts-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "accounts.sqlite");
  const original = await openAccounts(path, 10000, "admin", "password");
  expect(original.getMode()).toBe("single");
  original.close();
  {
    using sql = new DatabaseSync(path);
    sql.exec(`
      DROP TABLE gatewaySettings;
      ALTER TABLE users DROP COLUMN planId;
      DROP TABLE plans;
      ALTER TABLE quotaUsage RENAME TO trialUsage;
      ${extra}
    `);
  }
  const migrated = await openAccounts(path, 10000, "admin");
  try {
    expect(migrated.getMode()).toBe(mode);
    expect(migrated.settings().registration).toBe(mode === "multi" ? "invite" : "open");
    migrated.setMode((await migrated.login("admin", "password")).token, { mode: "single" });
  } finally { migrated.close(); }
  const reopened = await openAccounts(path, 10000, "admin");
  try { expect(reopened.getMode()).toBe("single"); }
  finally { reopened.close(); }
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

test.each([
  { hasOverride: true, official: false, defaultPlanId: "monthly-200" },
  { hasOverride: false, official: false, defaultPlanId: "monthly-200" },
  { hasOverride: true, official: true, defaultPlanId: "official-trial" },
])("migrates saved quotas and H1 period usage ($hasOverride override column, $official official trial)", async ({
  hasOverride, official, defaultPlanId,
}) => {
  const dir = await mkdtemp(join(tmpdir(), "alter-accounts-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "accounts.sqlite");
  {
    using db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, passwordHash TEXT NOT NULL,
        role TEXT NOT NULL, disabled INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, lastLoginAt INTEGER, port INTEGER UNIQUE,
        tokenQuota INTEGER);
      CREATE TABLE gatewaySettings (id INTEGER PRIMARY KEY, mode TEXT NOT NULL, setupCodeHash TEXT);
      INSERT INTO gatewaySettings VALUES(1,'multi',NULL);
      CREATE TABLE trialUsage (userId TEXT NOT NULL REFERENCES users(id), period TEXT NOT NULL, tokens INTEGER NOT NULL,
        PRIMARY KEY (userId, period));
      INSERT INTO users VALUES ('a','admin','x','admin',0,0,NULL,NULL,NULL),
        ('limited','limited','x','user',0,0,NULL,NULL,500), ('same','same','x','user',0,0,NULL,NULL,500),
        ('unlimited','unlimited','x','user',0,0,NULL,NULL,NULL), ('default','default','x','user',0,0,NULL,NULL,1000);
      INSERT INTO trialUsage VALUES ('default','first-day',123), ('default','2026-12-10',456);
    `);
    if (hasOverride) db.exec(`
      ALTER TABLE users ADD COLUMN tokenQuotaOverride INTEGER NOT NULL DEFAULT 0;
      UPDATE users SET tokenQuotaOverride=1 WHERE id IN ('limited','same','unlimited');
    `);
  }

  const migrated = await openAccounts(path, 10000, "admin", undefined, [], 200, official);
  try {
    expect(migrated.settings()).toEqual({ registration: "invite", defaultPlanId });
    expect(migrated.find("limited")?.planId).toBe("monthly-500");
    expect(migrated.find("same")?.planId).toBe("monthly-500");
    expect(migrated.plans().filter(p => p.id === "monthly-500")).toEqual([
      { id: "monthly-500", name: "每月 0.05 万", stages: [{ hours: null, window: "month", limit: 500 }] },
    ]);
    expect(migrated.find("unlimited")?.planId).toBe("unlimited");
    expect(migrated.find("default")?.planId).toBe(hasOverride ? null : "monthly-1000");
    expect(migrated.periodTokens("default", "first-day")).toBe(123);
    expect(migrated.periodTokens("default", "2026-12-10")).toBe(456);
    migrated.patchPlan("monthly-500", { name: "自定义" });
    migrated.patchSettings({ registration: "open" });
  } finally { migrated.close(); }
  const reopened = await openAccounts(path, 10000, "admin", undefined, [], 1000, !official);
  onTestFinished(reopened.close);
  expect(reopened.settings()).toEqual({ registration: "open", defaultPlanId });
  expect(reopened.effectivePlan("monthly-500").name).toBe("自定义");
  expect(reopened.find("default")?.planId).toBe(hasOverride ? null : "monthly-1000");
  expect((await reopened.register({ username: "newcomer", password: "abcdefgh" })).planId).toBeNull();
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
