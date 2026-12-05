import { cliEffectFor } from "@alter/node-protocol";
import { expect, it } from "vitest";
import { cliRules, discoverCli } from "../src/cli.ts";
import { definition, presetConfig } from "../src/index.ts";

const github = presetConfig("github", { auth: "gh" });
if (github.kind !== "cli") throw new Error("Expected the GitHub CLI preset");
const rules = cliRules(github.config)!;

it.each([
  { args: ["--debug", "-R", "owner/repo", "pr", "view", "27"], effect: "read" },
  { args: ["pr", "--repo=owner/repo", "list"], effect: "read" },
  { args: ["--hostname=github.com", "browse", "-n"], effect: "read" },
  { args: ["--", "pr", "diff"], effect: "read" },
  { args: ["browse", "--branch", "main"], effect: "write" },
  { args: ["search", "issues"], effect: "read" },
  { args: ["-R", "owner/repo", "issue", "close", "27"], effect: "irreversible" },
  { args: ["release", "delete"], effect: "irreversible" },
  { args: ["pr", "create"], effect: "write" },
  { args: ["unknown", "pr", "view"], effect: "write" },
  { args: ["api", "user"], effect: "read" },
  { args: ["api", "user", "--hostname", "github.com", "--method", "GET"], effect: "read" },
  { args: ["api", "-X", "get", "user"], effect: "read" },
  { args: ["api", "-XGET", "user"], effect: "read" },
  { args: ["api", "-X=GET", "user"], effect: "read" },
  { args: ["api", "user", "--method=GET"], effect: "read" },
  { args: ["api", "user", "-iXGET"], effect: "read" },
  { args: ["api", "-XGET", "user", "--method=POST"], effect: "write" },
  { args: ["api", "user", "--method=POST", "-X", "GET"], effect: "read" },
  { args: ["--method=POST", "api", "user"], effect: "write" },
  { args: ["-X", "GET", "api", "user"], effect: "read" },
  { args: ["-XPOST", "api", "user"], effect: "write" },
  { args: ["api", "user", "-X"], effect: "write" },
  { args: ["api", "user", "--method=HEAD"], effect: "write" },
  { args: ["api", "-iXPUT", "user"], effect: "write" },
  { args: ["api", "graphql", "-f", "query=mutation{}"], effect: "write" },
  { args: ["api", "user", "-Fvalue=1"], effect: "write" },
  { args: ["api", "user", "--raw-field=value=1"], effect: "write" },
  { args: ["api", "user", "--input=-"], effect: "write" },
  { args: ["api", "user", "--method=GET", "--field", "page=1"], effect: "read" },
  { args: ["api", "-H", "-XGET", "user", "-XPOST"], effect: "write" },
  { args: ["api", "-XPOST", "user", "--", "--method=GET"], effect: "write" },
  { args: ["api", "--", "--method=POST"], effect: "read" },
])("classifies $args as $effect", ({ args, effect }) => {
  expect(cliEffectFor(rules, { args })).toBe(effect);
});

it("validates prefixes and puts the configured effects ahead of truncated help", async () => {
  const config = { command: "unused", help: "h".repeat(5000),
    effects: { read: [["list"], ["show", "item"]], irreversible: [["delete"]] } };
  expect(definition("cli", config)).toEqual({ kind: "cli", config });
  for (const effects of [{ read: [[], ["show"]] }, { read: ["list"] }, { write: [["edit"]] }]) {
    expect(() => definition("cli", { ...config, effects })).toThrow(/prefixes/);
  }
  const [tool] = (await discoverCli(config, "Fixture", async value => value, AbortSignal.timeout(1000))).tools;
  expect(tool!.description).toBe("Fixture\n只读：list、show item；不可撤销需审批：delete；其余按写入处理\n" + "h".repeat(4000));
  expect(tool!.effectFor?.({ args: ["--quiet", "show", "item", "42"] })).toBe("read");
  expect(tool!.effectFor?.({ args: [42] })).toBe("write");
});
