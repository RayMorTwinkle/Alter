import { createWriteStream } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, posix } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { create, extract } from "tar";

const transient = (name: string) => /(?:-wal|-shm|-journal|\.lock|\.lck)$|^\.lock$/i.test(name);

export async function validateBrainData(dir: string) {
  const main = join(dir, "main.sqlite");
  if (!(await lstat(main)).isFile()) throw new Error("Missing main.sqlite");
  using db = new DatabaseSync(main);
  if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("Invalid main.sqlite");
  db.exec("PRAGMA journal_mode=DELETE");
}

// Call only after the Brain has stopped. Keep each database's committed WAL data in its snapshot.
export async function archiveBrainData(source: string, file: string, prepare?: (stage: string) => void) {
  const stage = await mkdtemp(join(tmpdir(), "alter-brain-snapshot-"));
  try {
    async function copy(from: string, to: string) {
      const entries = await readdir(from, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (from === source && error.code === "ENOENT") return [];
        throw error;
      });
      for (const entry of entries) {
        if (transient(entry.name) || /^\.env(?:\.|$)/i.test(entry.name)) continue;
        const input = join(from, entry.name), output = join(to, entry.name);
        if (entry.isDirectory()) {
          await mkdir(output, { mode: 0o700 });
          await copy(input, output);
        } else if (entry.isFile()) {
          if (entry.name.endsWith(".sqlite") || entry.name.endsWith(".db")) {
            using db = new DatabaseSync(input, { readOnly: true });
            await backup(db, output);
            using snapshot = new DatabaseSync(output);
            snapshot.exec("PRAGMA journal_mode=DELETE");
          } else await cp(input, output);
        }
      }
    }
    await copy(source, stage);
    const entries = await readdir(stage);
    if (!entries.includes("main.sqlite")) {
      using db = new DatabaseSync(join(stage, "main.sqlite"));
      db.exec("PRAGMA user_version=0");
    }
    prepare?.(stage);
    await packBrainDirectory(stage, file);
  } finally { await rm(stage, { recursive: true, force: true }); }
}

export async function packBrainDirectory(dir: string, file: string) {
  await pipeline(create({ cwd: dir, gzip: true, strict: true, portable: true }, ["."]),
    createWriteStream(file, { mode: 0o600 }));
}

export async function unpackBrainArchive(file: string, dir: string, runtime = false) {
  let invalid = false;
  await extract({ file, cwd: dir, strict: true, preserveOwner: false, chmod: false,
    filter(path, entry) {
      if (!("type" in entry)) return false;
      const name = basename(path);
      const normalized = posix.normalize(path);
      const safe = !path.includes("\\") && !posix.isAbsolute(path) && !path.split("/").includes("..") &&
        !/^[A-Za-z]:/.test(path) && !/(?:^|\/)\.env(?:\.|\/|$)/i.test(path);
      const target = entry.linkpath && posix.normalize(posix.join(posix.dirname(normalized), entry.linkpath));
      const link = runtime && process.platform !== "win32" && entry.type === "SymbolicLink" && target && !posix.isAbsolute(entry.linkpath!) &&
        !entry.linkpath!.includes("\\") && target !== ".." && !target.startsWith("../") && !/^[A-Za-z]:/.test(entry.linkpath!);
      if (!safe || (!entry.type.match(/^(?:File|OldFile|Directory)$/) && !link)) { invalid = true; return false; }
      return runtime || !transient(name);
    },
  });
  if (invalid) throw new Error("Invalid Brain archive entry");
  if (!runtime) await validateBrainData(dir);
}

// Junctions need absolute targets. Create them only after the runtime is in its final directory.
export async function restoreWindowsBrainLinks(dir: string) {
  const links: unknown = JSON.parse(await readFile(join(dir, ".brain-links.json"), "utf8"));
  if (!links || typeof links !== "object" || Array.isArray(links)) throw new Error("Invalid Brain dependency map");
  const localPath = (name: unknown) => {
    if (typeof name !== "string" || name.split("/").some(part => !part || part === "." || part === ".." ||
      /[<>:"\\|?*\x00-\x1f]|[. ]$/.test(part))) throw new Error("Invalid Brain dependency path");
    return join(dir, ...name.split("/"));
  };
  // All parents and targets must be actual directories supplied by the archive, before any junction exists.
  const entries = await Promise.all(Object.entries(links).map(async ([name, target]) => {
    const link = localPath(name), destination = localPath(target);
    if (!(await lstat(join(link, "..")).catch(() => null))?.isDirectory() || !(await lstat(destination)).isDirectory()) {
      throw new Error("Missing Brain dependency directory");
    }
    return { link, destination };
  }));
  for (const { link, destination } of entries) await symlink(destination, link, "junction");
}
