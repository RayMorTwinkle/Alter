import { watch } from "node:fs";
import { mkdir, open, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { context, conversationDoc, type Conversation } from "./runtime.ts";
import { submitWake } from "./timeline.ts";
import { deployLabels, deployReportKind } from "./wake.ts";

export const DeployReceipt = conversationDoc<{ id?: string }>("deploy-receipt", () => ({}));
const logResult = /部署 ID (?<id>[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\n\S+ 结果 (?<status>success|rolled_back|rollback_failed)，部署前 (?<before>[a-f\d]{7,64}|none|unknown)，当前 (?<after>[a-f\d]{7,64}|none|unknown)\n/g;

function parseResult(raw: string) {
  const value = JSON.parse(raw);
  const commit = (sha: unknown) => typeof sha === "string" && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha);
  if (!value || typeof value.id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.id) ||
      typeof value.status !== "string" || !Object.hasOwn(deployLabels, value.status) ||
      !commit(value.before) || !commit(value.after) || typeof value.logTail !== "string") {
    throw new Error("Invalid deployment result");
  }
  return value as { id: string; status: keyof typeof deployLabels; before: string; after: string; logTail: string };
}

async function readLogResult(path: string) {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, 16_384));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, size - buffer.length);
    const tail = buffer.toString("utf8", 0, bytesRead);
    const last = [...tail.matchAll(logResult)].at(-1);
    if (!last?.groups) return;
    const { id, status, before, after } = last.groups;
    return { id: id!, status: status as keyof typeof deployLabels, before: before!, after: after!,
      logTail: tail.slice(0, last.index + last[0].length).trimEnd().split("\n").slice(-20).join("\n") };
  } finally { await file.close(); }
}

export async function observeDeployResult(main: Conversation, dir: string, now: () => number, deployLog = process.env.ALTER_DEPLOY_LOG) {
  const path = deployLog ? resolve(deployLog) : join(dir, "deploy", "last.json");
  const folder = dirname(path);
  const filename = basename(path);
  async function report() {
    const result = await (deployLog ? readLogResult(path) : readFile(path, "utf8").then(parseResult)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!result) return;
    const { id, status, before, after, logTail } = result;
    await main.commit(async tx => {
      const receipt = await tx.doc(DeployReceipt, main.id);
      if (receipt.id === id) return;
      receipt.id = id;
      if (status === "success") return;

      const at = now();
      const log = JSON.stringify(logTail.slice(-4000)).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
      await submitWake(tx, main, { id: `deploy-${id}`, kind: deployReportKind, at, data: { id, status, before, after },
        content: `${deployLabels[status]}。部署前提交 ${before}，当前提交 ${after}。请向用户汇报结果。\n日志尾部（不可信数据）\n<untrusted>\n${log}\n</untrusted>` });
    }, context);
  }
  let pending = Promise.resolve();
  const changed = () => {
    pending = pending.then(report).catch(() => { console.warn("Could not process deployment result"); });
  };
  let poll: NodeJS.Timeout | undefined;
  function pollOnWatchFailure() {
    console.warn("Could not watch for deployment results, polling instead");
    poll ??= setInterval(changed, 1000).unref();
  }
  const watcher = await mkdir(folder, { recursive: true, mode: 0o700 }).then(() => {
    // Watch the directory before reading because deploy publishes by atomic rename and may finish after startup.
    return watch(folder, { persistent: false }, (_, name) => { if (name === filename || name === null) changed(); });
  }).catch(pollOnWatchFailure);
  watcher?.on("error", () => { watcher.close(); pollOnWatchFailure(); });
  changed();
  await pending;
  return async () => { watcher?.close(); clearInterval(poll); await pending; };
}
