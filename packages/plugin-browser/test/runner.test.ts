import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { runEgo } from "../src/ego.ts";

vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), spawn: vi.fn() }));
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

function child() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  return child;
}

it("passes the script only on stdin and collects UTF-8 output from both streams", async () => {
  const proc = child();
  const script = 'console.log("some argument")';
  const running = runEgo(script);
  expect(spawn).toHaveBeenCalledWith("ego-browser", ["nodejs"], { stdio: "pipe" });
  expect(proc.stdin.read().toString()).toBe(script);
  const bytes = Buffer.from("示例");
  proc.stdout.write(bytes.subarray(0, 2));
  proc.stdout.write(bytes.subarray(2));
  proc.stderr.write("ALTER_BROWSER 1\n");
  proc.emit("close", 0, null);
  await expect(running).resolves.toBe("示例\nALTER_BROWSER 1\n");
});

it("requests the guide through the skill subcommand and preserves its output", async () => {
  const proc = child();
  const running = runEgo("", { command: "skill" });
  expect(spawn).toHaveBeenCalledWith("ego-browser", ["skill"], { stdio: "pipe" });
  expect(proc.stdin.read()).toBeNull();
  proc.stdout.write("guide\n");
  proc.emit("close", 0, null);
  await expect(running).resolves.toBe("guide\n");
});

it("reports a failing exit with only the last 2048 stderr characters", async () => {
  const proc = child();
  const running = runEgo("example");
  proc.stderr.write("discarded" + "x".repeat(2048));
  proc.stderr.write("error");
  proc.emit("close", 2, null);
  await expect(running).rejects.toThrow(new Error("ego-browser exited (2): " + "x".repeat(2043) + "error"));
});

it.each([undefined, 1234])("kills the child at the configured timeout (%s)", async timeoutMs => {
  vi.useFakeTimers();
  const proc = child();
  const running = runEgo("example", { timeoutMs });
  const deadline = timeoutMs ?? 90_000;
  vi.advanceTimersByTime(deadline - 1);
  expect(proc.kill).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
  await expect(running).rejects.toThrow(`${deadline / 1000} seconds`);
  proc.emit("close", null, "SIGKILL");
});

it("checks the ego runtime without opening a task space", async () => {
  const { browserInstance } = await import("../src/settings.ts");
  const runner = vi.fn(async () => "ALTER_EGO_READY true\n");
  const plugin = browserInstance(runner);
  expect(await plugin.status()).toMatchObject({ state: "ok", checks: [{ id: "ego", ok: true }] });
  expect(runner.mock.calls[0]).toEqual([expect.stringContaining("listTaskSpaces()"), expect.objectContaining({ timeoutMs: 2000 })]);
  runner.mockRejectedValueOnce(new Error("unavailable"));
  expect(await plugin.status()).toMatchObject({ state: "error", checks: [{ id: "ego", ok: false }] });
});

it("reports a change when a browser computer comes online", async () => {
  const { browserInstance } = await import("../src/settings.ts");
  const list: { id: string; online: boolean; capabilities: string[] }[] = [];
  let report: (() => void) | undefined;
  const nodes = { all: async () => list, selectBrowser: vi.fn(), callBrowser: vi.fn(),
    subscribeBrowser(fn: () => void) { report = fn; return () => { report = undefined; }; },
  } as never;
  const changed = vi.fn();
  const instance = browserInstance(vi.fn(), { mode: "node", nodes }, changed, 10);
  expect(await instance.status()).toMatchObject({ state: "error" });
  const stop = await instance.plugin.start!({} as never);
  list.push({ id: "mac", online: true, capabilities: ["browser"] });
  report?.();
  expect(changed).toHaveBeenCalledTimes(1);
  expect(await instance.status()).toMatchObject({ state: "ok" });
  await stop?.();
});
