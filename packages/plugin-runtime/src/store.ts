import { openKV } from "./kv.ts";
import { localDay, type PollerState } from "@alter/plugin-sdk/poller";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { check, expanded, permissions, PluginError, type Manifest } from "./manifest.ts";
import { activatePackage, preparePackage, verify } from "./packages.ts";

export type Status = "enabled" | "disabled" | "paused" | "quarantined";
export const freshProgress = (): PollerState => ({
  seen: [], baseline: false, failures: 0, invalid: 0, paused: false, lastPollAt: 0, nextPollAt: 0, day: "", count: 0, error: null,
});
type Dependencies = Record<string, string>;
export type Version = { installedAt: number; userApproved: boolean; dependencies?: Dependencies; manifest: Manifest; sha: string; sources: Record<string, PollerState>; status: Status; failures: number };
type Proposal = { manifest: Manifest; sha: string; path: string; staged: string; dependencies?: Dependencies };
type Entry = { pending?: Proposal; versions: Version[] };
export function openStore(data: string, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", onDeactivate?: (id: string) => void,
  enabled = (version: Version) => version.status === "enabled") {
  const root = join(data, "plugins"), packages = join(root, "packages"), file = join(root, "registry.json");
  mkdirSync(root, { mode: 0o700, recursive: true });
  let entries: Record<string, Entry> = {};
  try { entries = JSON.parse(readFileSync(file, "utf8")); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  function get(id: string) {
    if (!Object.hasOwn(entries, id)) throw new PluginError("Unknown external plugin", 404);
    return entries[id]!;
  }
  const active = (id: string) => get(id).versions.at(-1);
  function save(next: Record<string, Entry>) {
    const tmp = file + "." + randomUUID();
    try { writeFileSync(tmp, JSON.stringify(next), { flag: "wx", mode: 0o600 }); renameSync(tmp, file); }
    finally { rmSync(tmp, { force: true }); }
    entries = next;
  }
  const kv = openKV(root);
  let migrated = false;
  for (const [id, entry] of Object.entries(entries)) for (const v of entry.versions) {
    if ("kv" in v) {
      kv.scope(id, v.sha).migrate(v.kv);
      Reflect.deleteProperty(v, "kv");
      migrated = true;
    }
  }
  if (migrated) save(entries);

  function change(id: string, fn: (e: Entry) => void) {
    const before = active(id);
    const e = structuredClone(get(id));
    fn(e); save({ ...entries, [id]: e });
    const after = active(id);
    if (before && (before.sha !== after?.sha || before.status !== after?.status)) onDeactivate?.(id);
  }
  function discard(pending: Proposal | undefined) {
    if (pending?.staged) rmSync(pending.staged, { recursive: true, force: true });
  }
  function view(id: string, today?: string) {
    const e = get(id), v = active(id), p = e.pending;
    const dependencyLabels = (deps: Dependencies = {}) => Object.entries(deps).map(([name, version]) => "npm " + name + "@" + version);
    const previous = v ? [...permissions(v.manifest), ...dependencyLabels(v.dependencies)] : [];
    const requested = p ? [...permissions(p.manifest), ...dependencyLabels(p.dependencies)] : [];
    const running = v !== undefined && enabled(v);
    const status = v?.status === "enabled" || v?.status === "disabled" ? running ? "enabled" as const : "disabled" as const : v?.status ?? "pending";
    return { id, status, active: v?.sha ?? null, manifest: v?.manifest ?? p!.manifest,
      failures: v?.failures ?? 0, sources: (v?.manifest.sources ?? []).map(({ name }) => {
        const s = v?.sources[name] ?? freshProgress();
        return { name, paused: s.paused, invalid: s.invalid, next: s.nextPollAt, lastPollAt: s.lastPollAt,
          nextPollAt: s.paused || !running ? null : s.nextPollAt,
          todayCount: s.count && s.day === (today ??= localDay(Date.now(), timeZone)) ? s.count : 0, error: s.error };
      }),
      versions: e.versions.map(x => ({ sha: x.sha, version: x.manifest.version })),
      pending: p ? { manifest: p.manifest, sha: p.sha, directory: p.path, codeUrl: pathToFileURL(p.path).href,
        dependencies: p.dependencies ?? {}, permissions: requested, removed: previous.filter(s => !requested.includes(s)),
        expanded: [...expanded(v?.manifest, p.manifest), ...dependencyLabels(p.dependencies).filter(s => !previous.includes(s))],
        summary: ["此插件以你的权限运行，可以读写文件、联网、执行命令", p.manifest.description, ...requested,
          ...p.manifest.secrets.map(s => s.name + " 用于" + s.purpose), "代码目录 " + p.path].join("\n") } : null };
  }
  return { root, kv, active, view, isActive: (id: string, sha: string) => entries[id]?.versions.at(-1)?.sha === sha,
    activeVersions: () => Object.values(entries).flatMap(e => e.versions.slice(-1)),
    list() {
      const today = localDay(Date.now(), timeZone);
      return Object.keys(entries).map(id => view(id, today));
    },
    secretNames: (id: string) => get(id).versions.flatMap(v => v.manifest.secrets.map(s => s.name)),
    async propose(path: string) {
      const pending = await preparePackage(root, path);
      const id = pending.manifest.id, old = entries[id]?.pending;
      try { save({ ...entries, [id]: { versions: entries[id]?.versions ?? [], pending } }); }
      catch (error) { discard(pending); throw error; }
      discard(old);
      return view(id).pending!;
    },
    async approve(id: string, sha: unknown, at = Date.now()) {
      const p = get(id).pending;
      check(p && p.sha === sha, "Pending hash does not match");
      verify(p.path, p.sha);
      try {
        change(id, e => {
          check(e.pending?.sha === p.sha && p.sha === sha, "Pending hash does not match");
          const old = e.versions.at(-1);
          const known = e.versions.find(v => v.sha === sha);
          check(known?.status !== "quarantined", "Version is quarantined");
          if (!known && old) kv.scope(id, p.sha).inherit(old.sha, p.manifest.resources.storageKB * 1024);
          if (existsSync(p.staged)) activatePackage(packages, p.staged, p.sha);
          else verify(join(packages, p.sha), p.sha);
          e.versions = e.versions.filter(v => v.sha !== sha);
          const version: Version = known ?? { installedAt: at, userApproved: true, sha: p.sha, manifest: p.manifest,
            sources: structuredClone(old?.sources ?? {}), status: "enabled", failures: 0 };
          if (!version.userApproved) version.status = "enabled";
          version.userApproved = true;
          version.dependencies = p.dependencies ?? {};
          e.versions.push(version);
          delete e.pending;
        });
      } finally { if (!get(id).pending) discard(p); }
    },
    reject(id: string) {
      const e = get(id);
      check(e.pending, "No pending install");
      if (e.versions.length) change(id, x => { delete x.pending; });
      else { const next = { ...entries }; delete next[id]; save(next); }
      discard(e.pending);
    },
    rollback(id: string, sha?: unknown) {
      change(id, e => {
        const index = sha === undefined ? e.versions.length - 2 : e.versions.findIndex(v => v.sha === sha);
        check(index >= 0 && index < e.versions.length - 1, "Unknown previous version");
        const target = e.versions[index]!;
        check(target.userApproved, "Version needs approval to run with user permissions");
        check(target.status !== "quarantined", "Version is quarantined");
        verify(join(packages, target.sha), target.sha);
        e.versions.splice(index, 1); e.versions.push(target);
      });
    },
    update(id: string, sha: string, fn: (v: Version) => void) {
      change(id, e => { const v = e.versions.at(-1); check(v?.sha === sha, "Plugin version changed"); fn(v); });
    },
    directory(sha: string) { const dir = join(packages, sha); verify(dir, sha); return dir; },
    remove(id: string) {
      const e = get(id), next = { ...entries };
      delete next[id]; save(next);
      onDeactivate?.(id);
      kv.remove(id);
      discard(e.pending);
      for (const v of e.versions) rmSync(join(packages, v.sha), { force: true, recursive: true });
    },
  };
}
export type Store = ReturnType<typeof openStore>;
