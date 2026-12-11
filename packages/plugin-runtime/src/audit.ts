import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
  renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { historyDays } from "@alter/core";

const day = 86_400_000;

export function openAudit(root: string) {
  const hot = join(root, "audit.jsonl");
  const archive = join(root, "audit-archive");
  function oldest() {
    const fd = openSync(hot, "r");
    try {
      const buffer = Buffer.alloc(4096);
      const length = readSync(fd, buffer, 0, buffer.length, 0);
      const head = buffer.toString("utf8", 0, length).split("\n", 1)[0]!;
      try {
        const { at } = JSON.parse(head);
        if (typeof at === "number") return at;
      } catch { /* A legacy audit file may begin with an undated or incomplete line. */ }
      return statSync(hot).birthtimeMs;
    } finally { closeSync(fd); }
  }
  function rotate() {
    mkdirSync(archive, { recursive: true, mode: 0o700 });
    const at = Date.now();
    if (existsSync(hot) && oldest() < at - historyDays * day) {
      renameSync(hot, join(archive, `audit-${at}-${randomUUID()}.jsonl`));
    }
    for (const name of readdirSync(archive)) {
      if (!/^audit-\d+-[a-f0-9-]+\.jsonl$/.test(name)) continue;
      const sealed = join(archive, name);
      const compressed = sealed + ".gz";
      const temp = compressed + ".tmp";
      writeFileSync(temp, gzipSync(readFileSync(sealed)), { mode: 0o600 });
      renameSync(temp, compressed);
      unlinkSync(sealed);
    }
  }
  let timer: NodeJS.Timeout | undefined;
  function attempt() {
    try { rotate(); } catch { console.warn("Alter plugin audit rotation will retry"); }
  }
  return {
    start() {
      if (timer) return;
      attempt();
      timer = setInterval(attempt, day).unref();
    },
    write(e: object) { appendFileSync(hot, JSON.stringify({ at: Date.now(), ...e }) + "\n", { mode: 0o600 }); },
    close() { clearInterval(timer); timer = undefined; },
  };
}
