import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, vi } from "vitest";

let home: string | undefined;
vi.mock("node:os", async importOriginal => ({
  ...await importOriginal<typeof import("node:os")>(),
  homedir: () => home ??= mkdtempSync(join(tmpdir(), "alter-test-home-")),
}));

afterAll(() => { if (home) rmSync(home, { recursive: true, force: true }); });
