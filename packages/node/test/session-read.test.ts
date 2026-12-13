import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, expect, test, vi } from "vitest";
import { dshLog } from "../src/adapters/dsh-history.ts";
import { directory, pair } from "../src/config.ts";
import { acpTranscript } from "../src/executor-plugins/opencode.ts";
import { readSession } from "../src/session-read.ts";
import { workspace } from "./helpers.ts";

const at = Date.parse("2026-02-01T00:00:00.000Z");
const items = [
  { kind: "user", text: "原生問題", at },
  { kind: "thinking", text: "想一想", at: at + 1 },
  { kind: "tool_call", tool: "Read", arguments: { path: "foo.txt" }, at: at + 2 },
  { kind: "tool_result", tool: "Read", text: "讀取失敗", isError: true, at: at + 3 },
  { kind: "assistant", text: "完成", at: at + 4 },
];
const fixture = (name: string) => readFileSync(new URL(`./fixtures/session-read/${name}.jsonl`, import.meta.url), "utf8");
afterEach(() => vi.unstubAllEnvs());

test.each(["claude-code", "codex", "dsh", "pi"] as const)("%s reads, filters and checks its native transcript", async harness => {
  const f = workspace(), cwd = directory(f.root);
  const sessionId = harness === "claude-code" ? "claude-history" : harness + "-history";
  const dsh = path.join(f.base, "dsh"), claude = path.join(f.base, "claude"), codex = path.join(f.base, "codex");
  vi.stubEnv("CLAUDE_CONFIG_DIR", claude);
  vi.stubEnv("CODEX_HOME", codex);
  vi.stubEnv("DSH_HOME", dsh);
  const files = {
    "claude-code": path.join(claude, "projects", "work", sessionId + ".jsonl"),
    codex: path.join(codex, "sessions", "2026", "02", "01", "rollout-date-" + sessionId + ".jsonl"),
    dsh: dshLog({ sessionId, cwd }, path.join(dsh, "sessions")),
    pi: path.join(f.dir, "pi-agent", "sessions", "native-" + sessionId + ".jsonl"),
  };
  const agent = { id: "pi", state: "ready", available: true, sessions: true, executable: process.execPath } as const;
  const request = { type: "sessions.read", requestId: "read", harness, sessionId } as const;
  const signal = AbortSignal.timeout(5000);
  function save(workdir: string) {
    const jsonl = fixture(harness).replaceAll('"$cwd"', () => JSON.stringify(workdir));
    writeFileSync(files[harness], harness === "dsh"
      ? Buffer.concat(jsonl.trimEnd().split("\n").map(row => zstdCompressSync(Buffer.from(row + "\n"))))
      : jsonl + '{"incomplete":');
  }
  try {
    pair(f.dir, "http://localhost", "user.test", undefined, [cwd]);
    mkdirSync(path.dirname(files[harness]), { recursive: true });
    save(cwd);
    const read = (extra = {}) => readSession(f.dir, [...f.harnesses, agent], { ...request, ...extra }, signal);
    expect(await read()).toEqual({ type: "sessions.read.result", harness, requestId: "read", cwd, inRoots: true, items });
    expect(await read({ since: at + 2, limit: 1 })).toMatchObject({ items: items.slice(-1) });
    expect(await read({ limit: 0 })).toMatchObject({ cwd, items: [] });
    expect(await read({ sessionId: "../../unknown" })).toMatchObject({ items: [], error: expect.stringContaining("找不到") });
    expect(await read({ sessionId: "invalid\0id" })).toMatchObject({ items: [], error: "无效的会话 ID" });
    if (process.platform !== "win32") {
      const link = path.join(cwd, "outside");
      symlinkSync(f.bin, link);
      save(link);
    } else save(f.bin);
    const outside = directory(f.bin);
    expect(await read()).toEqual({ type: "sessions.read.result", harness, requestId: "read", cwd: outside, inRoots: false, items });
    expect(await read({ limit: 0 })).toMatchObject({ cwd: outside, inRoots: false, items: [] });
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});

test("OpenCode ACP history filters other sessions and merges replay chunks", () => {
  const history = acpTranscript("opencode-history");
  for (const line of fixture("opencode").trim().split("\n")) history.update(JSON.parse(line));
  expect(history.items).toEqual(items);
});

test("OpenCode exports by ID without ACP and falls back if export is unavailable", async () => {
  const f = workspace(), root = directory(f.root);
  const cwd = path.join(root, "removed-worktree"), sessionId = "ses_test123";
  const exportFile = path.join(root, "opencode-export.json");
  const traceFile = path.join(root, "trace.jsonl");
  try {
    pair(f.dir, "http://localhost", "user.test", undefined, [root]);
    const data = readFileSync(new URL("./fixtures/session-read/opencode-export.json", import.meta.url), "utf8");
    writeFileSync(exportFile, data.replace('"$cwd"', () => JSON.stringify(cwd)));
    const request = { type: "sessions.read", requestId: "read", harness: "opencode", sessionId } as const;
    const read = (extra?: { since?: number; limit?: number }) =>
      readSession(f.dir, f.harnesses, { ...request, ...extra }, AbortSignal.timeout(5000));
    expect(await read()).toEqual({ type: "sessions.read.result", requestId: "read", harness: "opencode", cwd, inRoots: false, items });
    expect(await read({ since: at + 2, limit: 1 })).toMatchObject({ items: items.slice(-1) });
    expect(readFileSync(traceFile, "utf8")).not.toContain("session/list");

    rmSync(exportFile);
    writeFileSync(path.join(root, "pages.json"), JSON.stringify([[{ sessionId, cwd }]]));
    expect(await read({ limit: 0 })).toMatchObject({ cwd, inRoots: false, items: [] });
    expect(readFileSync(traceFile, "utf8")).toContain("session/list");
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});

test("Claude reads the whole transcript after the recorded cwd disappears", async () => {
  const f = workspace(), cwd = directory(f.root);
  const missing = path.join(cwd, "removed-worktree");
  const projects = path.join(f.base, "projects", "fixture");
  vi.stubEnv("CLAUDE_CONFIG_DIR", f.base);
  try {
    pair(f.dir, "http://localhost", "user.test", undefined, [cwd]);
    mkdirSync(projects, { recursive: true });
    const rows = fixture("claude-code").trimEnd().split("\n");
    writeFileSync(path.join(projects, "claude-history.jsonl"), rows.map((row, i) =>
      row.replace('"$cwd"', () => JSON.stringify(i < 2 ? cwd : missing))).join("\n") + "\n");
    const request = { type: "sessions.read", requestId: "read", harness: "claude-code", sessionId: "claude-history" } as const;
    const read = (limit?: number) => readSession(f.dir, f.harnesses, { ...request, limit }, AbortSignal.timeout(5000));
    expect(await read()).toEqual({ type: "sessions.read.result", requestId: "read", harness: "claude-code", cwd: missing, inRoots: false, items });
    expect(await read(0)).toMatchObject({ cwd: missing, inRoots: false, items: [] });
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});
