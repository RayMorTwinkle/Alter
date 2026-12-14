import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { HttpError } from "@alter/server/static";
import { defaultTokenQuota, monthlyPlan, officialTrialId, planFields, seededPlans, type HubSettings, type Plan } from "./plans.ts";

const derive = promisify(scrypt);
export const day = 86_400_000;
export const sessionLifetime = 365 * day;
const random = (size: number) => randomBytes(size).toString("base64url");
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const pairingAlphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const usernamePattern = /^[A-Za-z0-9_]{3,20}$/;
const pairingPattern = new RegExp("^[" + pairingAlphabet + "]{4}-?[" + pairingAlphabet + "]{4}$");
const pairingCode = () => Array.from({ length: 8 }, () => pairingAlphabet[randomInt(pairingAlphabet.length)]).join("");
const displayCode = (code: string) => code.slice(0, 4) + "-" + code.slice(4);
export type GatewayMode = "single" | "multi";
export const setupRequired = "请先完成首次设置";
type PairingPurpose = "node" | "brain";
export const adminBrainError = "管理员 Brain 只能在服务器上运行";
export const localBrainConflict = "这个账号已经有本地 Brain";
export function requireBrainUser(user: User) {
  if (user.role === "admin") throw new HttpError(403, adminBrainError);
}

const pairingLifetime = 10 * 60_000;

export type User = {
  id: string; username: string; role: "admin" | "user"; disabled: boolean;
  createdAt: number; lastLoginAt: number | null; port: number | null; planId: string | null;
  brain: "none" | "cloud" | "local";
};
export type ModelSource = "node" | "instance" | "brain";
export type TokenUsage = { inputTokens: number; outputTokens: number };
type Usage = TokenUsage & { requests: number };
type OwnModelView = { baseUrl: string; model: string; keyHint: string };
type OwnModel = OwnModelView & { encryptedKey: string };
const emptyUsage: Usage = { requests: 0, inputTokens: 0, outputTokens: 0 };
const sums = "SUM(requests) AS requests, SUM(inputTokens) AS inputTokens, SUM(outputTokens) AS outputTokens";
type Invite = {
  code: string; createdBy: string; createdAt: number; expiresAt: number;
  usedBy: string | null; usedAt: number | null; revoked: boolean; uses: number; maxUses: number;
};
export const identity = ({ id, username, role }: User) => ({ id, username, role });

function validName(name: unknown, message = "Invalid username"): asserts name is string {
  if (typeof name !== "string" || !usernamePattern.test(name)) throw new HttpError(400, message);
}

async function hash(password: unknown, bootstrap = false) {
  if (typeof password !== "string" || !password || (!bootstrap && password.length < 8)) throw new HttpError(400, "Password must have at least 8 characters");
  const salt = random(16);
  return salt + "." + (await derive(password, salt, 64) as Buffer).toString("hex");
}

export async function openAccounts(path: string, basePort: number, adminName: string, adminPassword?: string,
    reservedPorts: number[] = [], newUserQuota: number | null = defaultTokenQuota, officialTrial = false) {
  const db = new DatabaseSync(path);
  const needsAdmin = () => !db.prepare("SELECT 1 FROM users WHERE role='admin'").get();
  const getMode = () => db.prepare("SELECT mode FROM gatewaySettings WHERE id=1").get()!.mode as GatewayMode;
  function insertAdmin(username: string, passwordHash: string, now: number, lastLoginAt: number | null = null) {
    const id = random(9);
    return db.prepare(`INSERT INTO users(id,username,passwordHash,role,createdAt,lastLoginAt)
      SELECT ?,?,?,'admin',?,? WHERE NOT EXISTS (SELECT 1 FROM users WHERE role='admin')`)
      .run(id, username, passwordHash, now, lastLoginAt).changes ? id : undefined;
  }
  function requireMulti(message: string) {
    if (getMode() === "single") throw new HttpError(403, message);
  }
  const checkRegistration = () => requireMulti("这台服务器只供管理员使用");
  const checkInviteCreation = () => requireMulti("请先开启多账号模式，再创建邀请码");
  function transaction<T>(fn: () => T) {
    db.exec("BEGIN IMMEDIATE");
    try { const value = fn(); db.exec("COMMIT"); return value; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  function insertPlan(plan: Plan) {
    db.prepare("INSERT OR IGNORE INTO plans(id,name,stages) VALUES(?,?,?)").run(plan.id, plan.name, JSON.stringify(plan.stages));
    return plan.id;
  }
  function hasColumn(table: string, column: string) {
    return !!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name=?").get(table, column);
  }
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, passwordHash TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('admin','user')), disabled INTEGER NOT NULL DEFAULT 0,
        createdAt INTEGER NOT NULL, lastLoginAt INTEGER, port INTEGER UNIQUE
      );
      CREATE TABLE IF NOT EXISTS invites (
        code TEXT PRIMARY KEY, createdBy TEXT NOT NULL REFERENCES users(id), createdAt INTEGER NOT NULL,
        expiresAt INTEGER NOT NULL, usedBy TEXT REFERENCES users(id), usedAt INTEGER, revoked INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS sessions (
        tokenHash TEXT PRIMARY KEY, userId TEXT NOT NULL REFERENCES users(id), expiresAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pairingCodes (
        codeHash TEXT PRIMARY KEY, userId TEXT NOT NULL REFERENCES users(id), expiresAt INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS ownModels (
        userId TEXT PRIMARY KEY REFERENCES users(id), baseUrl TEXT NOT NULL, model TEXT NOT NULL,
        keyHint TEXT NOT NULL, encryptedKey TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS modelUsage (
        userId TEXT NOT NULL REFERENCES users(id), month TEXT NOT NULL, model TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('node','instance','brain')), requests INTEGER NOT NULL DEFAULT 0,
        inputTokens INTEGER NOT NULL DEFAULT 0, outputTokens INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (month, userId, model, source)
      );
    `);
    // usedBy keeps the latest registrant; uses/maxUses let one code admit several roommates.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('invites') WHERE name='maxUses'").get()) db.exec(`
      ALTER TABLE invites ADD COLUMN uses INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE invites ADD COLUMN maxUses INTEGER NOT NULL DEFAULT 1;
      UPDATE invites SET uses=1 WHERE usedBy IS NOT NULL;
    `);
    transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS gatewaySettings (
          id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL CHECK(mode IN ('single','multi')),
          setupCodeHash TEXT
        );
        INSERT OR IGNORE INTO gatewaySettings(id,mode)
          SELECT 1,CASE WHEN (SELECT COUNT(*) FROM users)>1 OR EXISTS(SELECT 1 FROM invites)
            THEN 'multi' ELSE 'single' END;
      `);
      if (!hasColumn("gatewaySettings", "defaultPlanId")) {
        db.exec(`
          CREATE TABLE plans (id TEXT PRIMARY KEY, name TEXT NOT NULL, stages TEXT NOT NULL);
          ALTER TABLE users ADD COLUMN planId TEXT REFERENCES plans(id);
          ALTER TABLE gatewaySettings ADD COLUMN defaultPlanId TEXT REFERENCES plans(id);
          ALTER TABLE gatewaySettings ADD COLUMN registration TEXT NOT NULL DEFAULT 'open' CHECK(registration IN ('open','invite'));
          UPDATE gatewaySettings SET registration='invite' WHERE mode='multi' OR EXISTS(SELECT 1 FROM invites);
        `);
        for (const plan of seededPlans) insertPlan(plan);
        const defaultPlanId = officialTrial ? officialTrialId : insertPlan(monthlyPlan(newUserQuota));
        db.prepare("UPDATE gatewaySettings SET defaultPlanId=? WHERE id=1").run(defaultPlanId);
        if (hasColumn("users", "tokenQuota")) {
          // Before the override column existed, every saved quota was treated as explicit.
          const isOverride = hasColumn("users", "tokenQuotaOverride") ? "tokenQuotaOverride=1" : "1";
          const quotas = db.prepare("SELECT DISTINCT tokenQuota FROM users WHERE " + isOverride).all() as { tokenQuota: number | null }[];
          const assign = db.prepare("UPDATE users SET planId=? WHERE tokenQuota IS ? AND " + isOverride);
          for (const { tokenQuota } of quotas) {
            assign.run(insertPlan(monthlyPlan(tokenQuota)), tokenQuota);
          }
        }
        if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='trialUsage'").get()) {
          db.exec("ALTER TABLE trialUsage RENAME TO quotaUsage");
        } else {
          db.exec(`CREATE TABLE quotaUsage (
            userId TEXT NOT NULL REFERENCES users(id), period TEXT NOT NULL, tokens INTEGER NOT NULL,
            PRIMARY KEY (userId, period)
          )`);
        }
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name='brain'").get()) db.exec(`
        ALTER TABLE users ADD COLUMN brain TEXT NOT NULL DEFAULT 'cloud' CHECK(brain IN ('none','cloud','local'));
        ALTER TABLE users ADD COLUMN brainTokenHash TEXT;
        ALTER TABLE users ADD COLUMN brainTrust TEXT;
      `);
      if (!String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='users'").get()?.sql).includes("'none'")) db.exec(`
        ALTER TABLE users RENAME COLUMN brain TO oldBrain;
        ALTER TABLE users ADD COLUMN brain TEXT NOT NULL DEFAULT 'cloud' CHECK(brain IN ('none','cloud','local'));
        UPDATE users SET brain=oldBrain;
        ALTER TABLE users DROP COLUMN oldBrain;
      `);
      if (!db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name='brainPrevious'").get()) {
        db.exec("ALTER TABLE users ADD COLUMN brainPrevious TEXT CHECK(brainPrevious IN ('none','cloud'))");
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('pairingCodes') WHERE name='purpose'").get()) {
        db.exec("ALTER TABLE pairingCodes ADD COLUMN purpose TEXT NOT NULL DEFAULT 'node'");
      }
      if (!String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='modelUsage'").get()?.sql).includes("'brain'")) db.exec(`
        ALTER TABLE modelUsage RENAME TO oldModelUsage;
        CREATE TABLE modelUsage (
          userId TEXT NOT NULL REFERENCES users(id), month TEXT NOT NULL, model TEXT NOT NULL,
          source TEXT NOT NULL CHECK(source IN ('node','instance','brain')), requests INTEGER NOT NULL DEFAULT 0,
          inputTokens INTEGER NOT NULL DEFAULT 0, outputTokens INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (month, userId, model, source)
        );
        INSERT INTO modelUsage SELECT * FROM oldModelUsage;
        DROP TABLE oldModelUsage;
      `);
    });
    if (needsAdmin() && adminPassword) {
      validName(adminName);
      const passwordHash = await hash(adminPassword, true);
      transaction(() => {
        insertAdmin(adminName, passwordHash, Date.now());
        db.exec("UPDATE gatewaySettings SET setupCodeHash=NULL WHERE id=1");
      });
    }
    if (needsAdmin()) {
      const code = transaction(() => {
        if (!needsAdmin()) return;
        const code = pairingCode();
        db.prepare("UPDATE gatewaySettings SET setupCodeHash=? WHERE id=1").run(digest(code));
        return code;
      });
      if (code) console.log(`首次设置码：${displayCode(code)}（在网页上创建管理员时需要）`);
    }
  } catch (error) { db.close(); throw error; }
  const fields = "id, username, role, disabled, createdAt, lastLoginAt, port, planId, brain";
  function user(row: Record<string, unknown>): User {
    return { ...row, disabled: !!row.disabled } as User;
  }
  function find(id: string) {
    const row = db.prepare("SELECT " + fields + " FROM users WHERE id=?").get(id);
    return row && user(row);
  }
  const inviteValid = "code=? AND uses<maxUses AND revoked=0 AND expiresAt>?";
  function settings() {
    return db.prepare("SELECT registration, defaultPlanId FROM gatewaySettings WHERE id=1").get() as HubSettings;
  }
  function planFromRow(row: Record<string, unknown>): Plan {
    return { id: String(row.id), name: String(row.name), stages: JSON.parse(String(row.stages)) };
  }
  function findPlan(id: string | null) {
    const row = db.prepare(`SELECT id,name,stages FROM plans WHERE id=COALESCE(?, (SELECT defaultPlanId FROM gatewaySettings WHERE id=1))`).get(id);
    return row && planFromRow(row);
  }
  function checkPlanId(id: unknown): asserts id is string {
    if (typeof id !== "string" || !db.prepare("SELECT 1 FROM plans WHERE id=?").get(id)) throw new HttpError(400, "套餐不存在");
  }
  function registrationInvite(code: unknown) {
    if ((code === undefined || code === "") && settings().registration === "open") return;
    if (typeof code !== "string" || !db.prepare("SELECT 1 FROM invites WHERE " + inviteValid).get(code, Date.now())) throw new HttpError(400, "Invalid or expired invite");
    return code;
  }
  function checkAdmin(token: string) {
    const actor = sessionUser(token);
    if (!actor) throw new HttpError(401, "Login required");
    if (actor.role !== "admin") throw new HttpError(403, "Administrator required");
    return actor;
  }
  function sessionUser(token: string) {
    const row = db.prepare("SELECT " + fields + " FROM users WHERE disabled=0 AND id=(SELECT userId FROM sessions WHERE tokenHash=? AND expiresAt>?)").get(digest(token), Date.now());
    return row && user(row);
  }
  function createSession(id: string, now: number) {
    const token = random(32);
    db.prepare("DELETE FROM sessions WHERE expiresAt<=?").run(now);
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(digest(token), id, now + sessionLifetime);
    return { user: find(id)!, token };
  }
  function checkSetup(code: unknown) {
    if (!needsAdmin()) throw new HttpError(409, "管理员已创建，请登录");
    const normalized = typeof code === "string" ? code.trim().toUpperCase() : "";
    const saved = db.prepare("SELECT setupCodeHash FROM gatewaySettings WHERE id=1").get()?.setupCodeHash;
    if (typeof saved !== "string" || !pairingPattern.test(normalized) ||
        !timingSafeEqual(Buffer.from(saved, "hex"), Buffer.from(digest(normalized.replace("-", "")), "hex"))) {
      throw new HttpError(403, "首次设置码无效，请查看网关日志获取当前设置码");
    }
  }
  function inviteView(row: Record<string, unknown>) { return { ...row, revoked: !!row.revoked } as Invite; }
  function nextPort() {
    const last = db.prepare("SELECT MAX(port) AS port FROM users").get()!;
    let port = Math.max(basePort, Number(last.port) + 1);
    while (reservedPorts.includes(port)) port++;
    if (port > 65535) throw new HttpError(409, "No instance ports left");
    return port;
  }
  return {
    find, checkAdmin, sessionUser, needsAdmin, getMode, checkRegistration, checkInviteCreation, close: () => db.close(),
    settings,
    patchSettings(input: Record<string, unknown>): HubSettings {
      if (!Object.keys(input).length || Object.keys(input).some(key => key !== "registration" && key !== "defaultPlanId")) {
        throw new HttpError(400, "无效的网关设置");
      }
      return transaction(() => {
        const current = settings();
        const registration = "registration" in input ? input.registration : current.registration;
        const defaultPlanId = "defaultPlanId" in input ? input.defaultPlanId : current.defaultPlanId;
        if (registration !== "open" && registration !== "invite") throw new HttpError(400, "注册方式必须为 open 或 invite");
        checkPlanId(defaultPlanId);
        db.prepare("UPDATE gatewaySettings SET registration=?,defaultPlanId=? WHERE id=1").run(registration, defaultPlanId);
        return { registration, defaultPlanId };
      });
    },
    plans: () => db.prepare("SELECT id,name,stages FROM plans ORDER BY rowid").all().map(planFromRow),
    effectivePlan: (planId: string | null) => findPlan(planId)!,
    createPlan(input: Record<string, unknown>): Plan {
      const plan = { id: random(9), ...planFields(input) };
      db.prepare("INSERT INTO plans(id,name,stages) VALUES(?,?,?)").run(plan.id, plan.name, JSON.stringify(plan.stages));
      return plan;
    },
    patchPlan(id: string, input: Record<string, unknown>): Plan {
      return transaction(() => {
        const previous = findPlan(id);
        if (!previous) throw new HttpError(404, "套餐不存在");
        const plan = { id, ...planFields(input, previous) };
        db.prepare("UPDATE plans SET name=?,stages=? WHERE id=?").run(plan.name, JSON.stringify(plan.stages), id);
        return plan;
      });
    },
    deletePlan(id: string) {
      transaction(() => {
        if (settings().defaultPlanId === id || db.prepare("SELECT 1 FROM users WHERE planId=?").get(id)) {
          throw new HttpError(409, "无法删除正在使用的套餐");
        }
        if (!db.prepare("DELETE FROM plans WHERE id=?").run(id).changes) throw new HttpError(404, "套餐不存在");
      });
    },
    setMode(token: string, { mode, acceptDisclaimer }: Record<string, unknown>): GatewayMode {
      checkAdmin(token);
      if (mode !== "single" && mode !== "multi") throw new HttpError(400, "模式必须为 single 或 multi");
      if (mode === "multi" && acceptDisclaimer !== true) throw new HttpError(400, "请先确认：不推荐一台服务器给多人用");
      db.prepare("UPDATE gatewaySettings SET mode=? WHERE id=1").run(mode);
      return mode;
    },
    async setup({ code, username, password }: Record<string, unknown>) {
      checkSetup(code);
      validName(username, "用户名须为 3–20 位英文字母、数字或下划线");
      if (typeof password !== "string" || password.length < 8) throw new HttpError(400, "密码至少需要 8 位");
      const passwordHash = await hash(password);
      return transaction(() => {
        checkSetup(code);
        if (db.prepare("SELECT 1 FROM users WHERE username=?").get(username)) throw new HttpError(409, "用户名已被使用");
        const now = Date.now();
        const id = insertAdmin(username, passwordHash, now, now)!;
        db.exec("UPDATE gatewaySettings SET setupCodeHash=NULL WHERE id=1");
        return createSession(id, now);
      });
    },
    users: () => db.prepare("SELECT " + fields + " FROM users ORDER BY createdAt").all().map(user),
    primaryAdmin: () => {
      const row = db.prepare("SELECT " + fields + " FROM users WHERE port IS NULL AND role='admin'").get();
      return row && user(row);
    },
    ownModel: (id: string) => db.prepare("SELECT baseUrl, model, keyHint, encryptedKey FROM ownModels WHERE userId=?")
      .get(id) as OwnModel | undefined,
    setOwnModel(id: string, { baseUrl, model, keyHint, encryptedKey }: OwnModel) {
      db.prepare(`INSERT INTO ownModels(userId,baseUrl,model,keyHint,encryptedKey) VALUES(?,?,?,?,?)
        ON CONFLICT(userId) DO UPDATE SET baseUrl=excluded.baseUrl, model=excluded.model,
        keyHint=excluded.keyHint, encryptedKey=excluded.encryptedKey`).run(id, baseUrl, model, keyHint, encryptedKey);
    },
    deleteOwnModel: (id: string) => db.prepare("DELETE FROM ownModels WHERE userId=?").run(id),
    usedTokens: (id: string, month: string) => Number(db.prepare(`SELECT COALESCE(SUM(inputTokens + outputTokens), 0) AS tokens
      FROM modelUsage WHERE month=? AND userId=? AND model!='hub/own'`).get(month, id)!.tokens),
    periodTokens: (id: string, period: string) => Number(db.prepare("SELECT tokens FROM quotaUsage WHERE userId=? AND period=?")
      .get(id, period)?.tokens ?? 0),
    addModelUsage(id: string, month: string, model: string, source: ModelSource, requests: number, tokens?: TokenUsage, period?: string) {
      const addMonthly = () => db.prepare(`INSERT INTO modelUsage(userId,month,model,source,requests,inputTokens,outputTokens) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(month,userId,model,source) DO UPDATE SET requests=requests+excluded.requests,
        inputTokens=inputTokens+excluded.inputTokens, outputTokens=outputTokens+excluded.outputTokens`)
        .run(id, month, model, source, requests, tokens?.inputTokens ?? 0, tokens?.outputTokens ?? 0);
      if (period === undefined || !tokens) { addMonthly(); return; }
      transaction(() => {
        addMonthly();
        db.prepare(`INSERT INTO quotaUsage(userId,period,tokens) VALUES(?,?,?)
          ON CONFLICT(userId,period) DO UPDATE SET tokens=tokens+excluded.tokens`)
          .run(id, period, tokens.inputTokens + tokens.outputTokens);
      });
    },
    modelUsage(id: string, month: string) {
      const byModel = db.prepare(`SELECT model, ${sums} FROM modelUsage WHERE month=? AND userId=? GROUP BY model ORDER BY model`)
        .all(month, id) as (Usage & { model: string })[];
      const totals = byModel.reduce((total, row) => ({ requests: total.requests + row.requests,
        inputTokens: total.inputTokens + row.inputTokens, outputTokens: total.outputTokens + row.outputTokens }), emptyUsage);
      return { month, ...totals, byModel };
    },
    adminUsage(month: string) {
      const users = db.prepare(`SELECT u.id, u.username, u.role, u.createdAt, u.planId,
        CASE WHEN o.userId IS NULL THEN 'plan' ELSE 'own' END AS mode,
        COALESCE(m.requests,0) AS requests, COALESCE(m.inputTokens,0) AS inputTokens, COALESCE(m.outputTokens,0) AS outputTokens
        FROM users u LEFT JOIN ownModels o ON o.userId=u.id
        LEFT JOIN (SELECT userId, ${sums} FROM modelUsage WHERE month=? GROUP BY userId) m ON m.userId=u.id
        ORDER BY u.createdAt`).all(month) as (Usage & Pick<User, "id" | "username" | "role" | "createdAt" | "planId"> & {
          mode: "plan" | "own";
        })[];
      return { month, users };
    },
    async register({ username, password, invite }: Record<string, unknown>) {
      checkRegistration();
      validName(username);
      registrationInvite(invite);
      const passwordHash = await hash(password);
      return transaction(() => {
        checkRegistration();
        const code = registrationInvite(invite);
        if (db.prepare("SELECT 1 FROM users WHERE username=?").get(username)) throw new HttpError(409, "Username already taken");
        const id = random(9), now = Date.now();
        db.prepare("INSERT INTO users(id,username,passwordHash,role,createdAt,brain) VALUES(?,?,?,'user',?,'none')")
          .run(id, username, passwordHash, now);
        if (code) db.prepare("UPDATE invites SET usedBy=?,usedAt=?,uses=uses+1 WHERE code=?").run(id, now, code);
        return find(id)!;
      });
    },
    async login(username: string, password: string) {
      const row = db.prepare("SELECT id,passwordHash FROM users WHERE username=? AND disabled=0").get(username);
      const stored = String(row?.passwordHash ?? "missing." + "00".repeat(64));
      const [salt, key] = stored.split(".");
      const actual = await derive(password, salt!, 64) as Buffer;
      if (!timingSafeEqual(actual, Buffer.from(key!, "hex")) || !row) throw new HttpError(401, "Invalid credentials");
      const now = Date.now(), id = String(row.id);
      return transaction(() => {
        if (!db.prepare("UPDATE users SET lastLoginAt=? WHERE id=? AND passwordHash=? AND disabled=0").run(now, id, stored).changes) throw new HttpError(401, "Invalid credentials");
        return createSession(id, now);
      });
    },
    brainUser(token: string) {
      const id = /^brain\.([\w-]+)\.([\w-]{43})$/.exec(token)?.[1];
      if (!id) return;
      const row = db.prepare("SELECT brainTokenHash, brainTrust FROM users WHERE id=? AND brain='local' AND disabled=0").get(id);
      if (typeof row?.brainTokenHash !== "string" || typeof row.brainTrust !== "string" ||
          !timingSafeEqual(Buffer.from(row.brainTokenHash, "hex"), Buffer.from(digest(token), "hex"))) return;
      const owner = find(id)!;
      requireBrainUser(owner);
      return { user: owner, encryptedTrust: row.brainTrust };
    },
    setLocalBrain(id: string, token: string, encryptedTrust: string) {
      const owner = find(id);
      if (!owner || owner.disabled) throw new HttpError(401, "User unavailable");
      requireBrainUser(owner);
      if (owner.brain === "local") throw new HttpError(409, localBrainConflict);
      db.prepare("UPDATE users SET brainPrevious=brain,brain='local',brainTokenHash=?,brainTrust=? WHERE id=?")
        .run(digest(token), encryptedTrust, id);
    },
    finishBrainSetup(id: string) {
      db.prepare("UPDATE users SET brainPrevious=NULL WHERE id=? AND brainPrevious IS NOT NULL").run(id);
    },
    cancelBrainSetup(id: string) {
      const result = db.prepare(`UPDATE users SET brain=brainPrevious,brainPrevious=NULL,brainTokenHash=NULL,brainTrust=NULL
        WHERE id=? AND brainPrevious IS NOT NULL`).run(id);
      if (!result.changes) throw new HttpError(409, "Brain 已完成设置");
    },
    issuePairingCode(token: string, purpose: PairingPurpose = "node") {
      return transaction(() => {
        const owner = sessionUser(token);
        if (!owner) throw new HttpError(401, "Login required");
        if (purpose === "brain") requireBrainUser(owner);
        const now = Date.now(), expiresAt = now + pairingLifetime;
        db.prepare("DELETE FROM pairingCodes WHERE expiresAt<=?").run(now);
        const insert = db.prepare("INSERT INTO pairingCodes(codeHash,userId,expiresAt,purpose) VALUES(?,?,?,?) ON CONFLICT(codeHash) DO NOTHING");
        for (;;) {
          const code = pairingCode();
          if (insert.run(digest(code), owner.id, expiresAt, purpose).changes) return { code: displayCode(code), expiresAt };
        }
      });
    },
    redeemPairingCode(input: unknown, purpose: PairingPurpose = "node") {
      const code = typeof input === "string" ? input.trim().toUpperCase() : "";
      const invalid = () => new HttpError(400, "Invalid or expired pairing code");
      if (!pairingPattern.test(code)) throw invalid();
      return transaction(() => {
        const now = Date.now();
        const row = db.prepare(`UPDATE pairingCodes SET used=1 WHERE codeHash=? AND expiresAt>? AND used=0 AND purpose=?
          AND userId IN (SELECT id FROM users WHERE disabled=0) RETURNING userId`).get(digest(code.replace("-", "")), now, purpose);
        if (!row) throw invalid();
        return purpose === "brain" ? { user: find(String(row.userId))!, token: "" } : createSession(String(row.userId), now);
      });
    },
    logout(token: string) { db.prepare("DELETE FROM sessions WHERE tokenHash=?").run(digest(token)); },
    async patch(token: string, id: string, input: Record<string, unknown>) {
      if (!Object.keys(input).length || Object.keys(input).some(k => !["role", "disabled", "password", "planId"].includes(k)) ||
          ("role" in input && input.role !== "admin" && input.role !== "user") ||
          ("disabled" in input && typeof input.disabled !== "boolean")) {
        throw new HttpError(400, "Invalid user patch");
      }
      const passwordHash = "password" in input ? await hash(input.password) : null;
      return transaction(() => {
        checkAdmin(token);
        const target = find(id);
        if (!target) throw new HttpError(404, "Unknown user");
        if (target.port === null && target.role === "admin" && (input.role === "user" || input.disabled)) {
          throw new HttpError(409, "Primary administrator must stay active");
        }
        if (target.brain === "local" && input.role === "admin") throw new HttpError(409, "运行本地 Brain 的账号无法晋升为管理员");
        const promote = target.brain === "none" && input.role === "admin";
        const planId = "planId" in input ? input.planId : target.planId;
        if (planId !== null) checkPlanId(planId);
        db.prepare("UPDATE users SET role=?,disabled=?,passwordHash=COALESCE(?,passwordHash),planId=?,port=?,brain=? WHERE id=?")
          .run(String(input.role ?? target.role), Number(input.disabled ?? target.disabled), passwordHash,
            planId, promote ? nextPort() : target.port, promote ? "cloud" : target.brain, id);
        if ("role" in input || "disabled" in input || "password" in input) {
          db.prepare("DELETE FROM sessions WHERE userId=?").run(id);
          db.prepare("UPDATE pairingCodes SET used=1 WHERE userId=? AND used=0").run(id);
        }
        return find(id)!;
      });
    },
    invites: () => db.prepare("SELECT * FROM invites ORDER BY createdAt DESC").all().map(inviteView),
    invite(createdBy: string, days: unknown = 7, code: unknown = random(18), maxUses: unknown = 1) {
      checkInviteCreation();
      if (typeof days !== "number" || !Number.isSafeInteger(days) || days <= 0 || !Number.isSafeInteger(Date.now() + days * day)) throw new HttpError(400, "Invalid validity in days");
      if (typeof code !== "string" || !/^[A-Za-z0-9_-]{4,64}$/.test(code)) throw new HttpError(400, "Invalid invite code");
      if (typeof maxUses !== "number" || !Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 100) throw new HttpError(400, "Invalid invite uses");
      if (db.prepare("SELECT 1 FROM invites WHERE code=?").get(code)) throw new HttpError(409, "Invite code already exists");
      const now = Date.now();
      return inviteView(db.prepare("INSERT INTO invites(code,createdBy,createdAt,expiresAt,maxUses) VALUES(?,?,?,?,?) RETURNING *")
        .get(code, createdBy, now, now + days * day, maxUses)!);
    },
    revoke(code: string) {
      if (!db.prepare("UPDATE invites SET revoked=1 WHERE code=?").run(code).changes) throw new HttpError(404, "Unknown invite");
    },
  };
}

export type Accounts = Awaited<ReturnType<typeof openAccounts>>;

// Count in-flight guesses too, so concurrent attempts cannot all enter scrypt before the first failure.
export function loginLimiter(now = Date.now) {
  const attempts = new Map<string, number[]>();
  return (username: string | undefined, ip: string, message = username === undefined ? "Too many pairing attempts" : "Too many login attempts") => {
    const time = now();
    for (const [key, times] of attempts) {
      while (times.length && times[0]! <= time - 60_000) times.shift();
      if (!times.length) attempts.delete(key);
    }
    const keys = ["ip:" + ip];
    if (username !== undefined) keys.push("name:" + username);
    if (keys.some(key => (attempts.get(key)?.length ?? 0) >= 10))
      throw new HttpError(429, message);
    for (const key of keys) {
      const times = attempts.get(key) ?? [];
      times.push(time);
      attempts.set(key, times);
    }
    return () => {
      for (const key of keys) {
        const times = attempts.get(key);
        const at = times?.indexOf(time) ?? -1;
        if (at >= 0) times!.splice(at, 1);
      }
    };
  };
}
