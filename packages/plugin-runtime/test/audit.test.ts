import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { openAudit } from "../src/audit.ts";

it("rotates aged plugin audit and continues writing the hot log", () => {
  const root = mkdtempSync(join(tmpdir(), "alter-plugin-audit-"));
  const file = join(root, "audit.jsonl");
  const archive = join(root, "audit-archive");
  const line = JSON.stringify({ at: Date.now() - 100 * 86_400_000, plugin: "test" }) + "\n";
  const log = openAudit(root);
  try {
    writeFileSync(file, line);
    log.start();
    log.write({ plugin: "today" });
    const [name] = readdirSync(archive);
    expect(name).toMatch(/\.jsonl\.gz$/);
    expect(gunzipSync(readFileSync(join(archive, name!))).toString()).toBe(line);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ plugin: "today" });
  } finally { log.close(); rmSync(root, { recursive: true, force: true }); }
});
