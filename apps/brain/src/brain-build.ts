import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BrainBuild } from "@alter/core";
import { repoRoot } from "@alter/core/gateway-trust";

function revision(value: unknown) {
  if (typeof value !== "string") return;
  const id = value.trim();
  if (/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(id)) return id.slice(0, 12);
  if (/^[\w][\w.+-]{0,127}$/.test(id)) return id;
}

function subjects(value = "") {
  return value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

export function brainBuild(env = process.env, root = repoRoot): BrainBuild {
  // An installed local Brain carries its own identity even if its environment came from a newer gateway.
  try {
    const manifest = JSON.parse(readFileSync(join(root, ".brain-runtime.json"), "utf8"));
    const installed = revision(manifest?.version);
    if (installed) return {
      revision: installed,
      changesSince: previous => previous === revision(manifest.changesFrom) && typeof manifest.changeSubjects === "string"
        ? subjects(manifest.changeSubjects) : [],
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Could not read Brain runtime revision");
  }

  const deployed = revision(env.ALTER_COMMIT);
  if (deployed) return {
    revision: deployed,
    changesSince: previous => previous === revision(env.ALTER_BUILD_FROM) ? subjects(env.ALTER_BUILD_SUBJECTS) : [],
  };

  function git(args: string[]) {
    try {
      return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1500 });
    } catch { return undefined; }
  }
  if (existsSync(join(root, ".git"))) {
    const head = git(["rev-parse", "--verify", "HEAD"])?.trim();
    const checkedOut = revision(head);
    if (checkedOut) return {
      revision: checkedOut,
      changesSince: previous => /^[a-f0-9]{12}$/.test(previous)
        ? subjects(git(["log", "-20", "--format=%s", `${previous}..${head}`, "--"])) : [],
    };
  }
  const pkg = JSON.parse(readFileSync(join(root, "apps/brain/package.json"), "utf8"));
  if (typeof pkg.version !== "string" || !pkg.version.trim()) throw new Error("Missing Brain package version");
  return { revision: pkg.version.trim() };
}
