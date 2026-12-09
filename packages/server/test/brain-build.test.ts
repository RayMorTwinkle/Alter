import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { brainBuild } from "../src/brain-build.ts";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "alter-brain-build-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("reads the deployed SHA and uses subjects only for the matching starting revision", () => {
  const build = brainBuild({ ALTER_COMMIT: "a".repeat(40), ALTER_BUILD_FROM: "b".repeat(12),
    ALTER_BUILD_SUBJECTS: "New feature\n\nImprove startup" }, root);
  expect(build.revision).toBe("a".repeat(12));
  expect(build.changesSince?.("b".repeat(12))).toEqual(["New feature", "Improve startup"]);
  expect(build.changesSince?.("c".repeat(12))).toEqual([]);
  expect(brainBuild({ ALTER_COMMIT: "build-42" }, root).revision).toBe("build-42");
});

it("uses the installed runtime manifest even when the gateway passes a different revision", async () => {
  await writeFile(join(root, ".brain-runtime.json"), JSON.stringify({
    version: "a".repeat(12), changesFrom: "b".repeat(12), changeSubjects: "Runtime update",
  }));
  const build = brainBuild({ ALTER_COMMIT: "c".repeat(40) }, root);
  expect(build.revision).toBe("a".repeat(12));
  expect(build.changesSince?.("b".repeat(12))).toEqual(["Runtime update"]);
  expect(build.changesSince?.("c".repeat(12))).toEqual([]);
});

it("falls back to the server package version without build or checkout metadata", async () => {
  await mkdir(join(root, "packages/server"), { recursive: true });
  await writeFile(join(root, "packages/server/package.json"), '{"version":"1.2.3"}');
  expect(brainBuild({ ALTER_COMMIT: " " }, root)).toEqual({ revision: "1.2.3" });
});
