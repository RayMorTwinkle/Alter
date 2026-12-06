import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sessionTranscriptMaxBytes } from "@alter/node-protocol";
import { object } from "../session-transcript.ts";
import { killTree, spawnTree } from "../spawn.ts";

export async function opencodeExport(executable: string, cwd: string, sessionId: string, signal: AbortSignal) {
  // The v2 CLI exports by ID without attaching the session or loading its model catalog.
  if (!/^ses_[a-zA-Z0-9]+$/.test(sessionId)) return;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  deadline.throwIfAborted();
  const dir = await mkdtemp(path.join(tmpdir(), "alter-opencode-")).catch(() => undefined);
  if (!dir) return;
  const file = path.join(dir, "export.json");
  try {
    // OpenCode 2.0 can exit before large writes to a pipe finish flushing.
    const output = await open(file, "wx", 0o600);
    try {
      if (deadline.aborted) return;
      const child = spawnTree(executable, ["session", "export", "--standalone", sessionId], cwd,
        process.env, ["ignore", output.fd, "ignore"]);
      const done = Promise.withResolvers<boolean>();
      const stop = () => done.resolve(false);
      child.once("error", stop);
      child.once("close", code => done.resolve(code === 0));
      deadline.addEventListener("abort", stop, { once: true });
      try {
        if (!await done.promise) return;
      } finally {
        deadline.removeEventListener("abort", stop);
        await killTree(child);
      }
      if ((await output.stat()).size > sessionTranscriptMaxBytes) return;
    } finally { await output.close(); }
    const data = object(JSON.parse(await readFile(file, { encoding: "utf8", signal: deadline })));
    const info = object(data.info), directory = object(info.location).directory;
    if (info.id === sessionId && typeof directory === "string" && Array.isArray(data.messages))
      return { cwd: directory, updatedAt: object(info.time).updated, messages: data.messages.map(object) };
  } catch {
    // Unsupported versions and failed exports can still serve history over ACP.
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
