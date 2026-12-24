import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTwoFilesPatch } from "diff";

export type SettingsSource = "api" | "bash" | "manual" | "restore" | "migration";
export type SettingsHistoryEntry = { id: string; source: SettingsSource; at: number; diff: string; truncated: boolean; path: string };

export function atomicWrite(path: string, content: string, beforeRename?: () => void) {
  const temp = path + "." + randomUUID();
  try {
    writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
    beforeRename?.();
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export function readRegularFile(path: string) {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (stat.isFile() && stat.nlink === 1) return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

export function settingsDiff(before: string, after: string) {
  return createTwoFilesPatch("a/config/user.yaml", "b/config/user.yaml", before, after, undefined, undefined, { context: 3 });
}

const entryId = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-(?:api|bash|manual|restore|migration)-[a-f0-9-]{36}$/;
const historyPath = "config/.history";

export function settingsHistory(dir: string, now: () => number) {
  const folder = join(dir, historyPath);
  const checkpoint = join(folder, ".current");
  const path = (id: string) => historyPath + "/" + id + ".yaml";
  function ensure() {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!lstatSync(folder).isDirectory()) throw new Error("Expected a regular settings history directory");
  }
  function ids() {
    ensure();
    return readdirSync(folder).flatMap(file => file.endsWith(".json") && entryId.test(file.slice(0, -5)) ? [file.slice(0, -5)] : []).sort().reverse();
  }
  function remove(id: string) {
    rmSync(join(folder, id + ".json"), { force: true });
    rmSync(join(dir, path(id)), { force: true });
  }
  let lastAt = Number.NEGATIVE_INFINITY;
  return {
    last() { ensure(); return readRegularFile(checkpoint); },
    checkpoint(content: string) { ensure(); atomicWrite(checkpoint, content); },
    entries(): SettingsHistoryEntry[] {
      return ids().flatMap(id => {
        const metadata = readRegularFile(join(folder, id + ".json"));
        if (metadata === undefined || !lstatSync(join(dir, path(id)), { throwIfNoEntry: false })?.isFile()) return [];
        const { source, at, diff, truncated } = JSON.parse(metadata) as Omit<SettingsHistoryEntry, "id" | "path">;
        return [{ id, source, at, diff, truncated, path: path(id) }];
      });
    },
    read(id: string) {
      if (!entryId.test(id)) return;
      ensure();
      if (!lstatSync(join(folder, id + ".json"), { throwIfNoEntry: false })?.isFile()) return;
      return readRegularFile(join(dir, path(id)));
    },
    save(before: string, after: string, source: SettingsSource) {
      ensure();
      const at = now();
      const newest = ids()[0]?.slice(0, 24).replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/, "T$1:$2:$3.$4Z");
      lastAt = Math.max(at, lastAt + 1, newest ? Date.parse(newest) + 1 : at);
      const id = new Date(lastAt).toISOString().replace(/[:.]/g, "-") + "-" + source + "-" + randomUUID();
      const diff = settingsDiff(before, after);
      atomicWrite(join(dir, path(id)), before);
      try { atomicWrite(join(folder, id + ".json"), JSON.stringify({ at, source, diff: diff.slice(0, 8192), truncated: diff.length > 8192 })); }
      catch (error) { remove(id); throw error; }
      return { id, undo: () => remove(id) };
    },
    prune() { for (const id of ids().slice(50)) remove(id); },
  };
}
