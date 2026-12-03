import { watch } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { context, conversationDoc, type Conversation } from "./runtime.ts";
import { submitWake } from "./timeline.ts";
import { deployReportKind } from "./wake.ts";

const DeployReceipt = conversationDoc<{ id?: string }>("deploy-receipt", () => ({}));
const labels = { success: "部署成功", rolled_back: "部署失败，已回滚", rollback_failed: "部署失败，回滚也失败", rejected: "部署未开始" };

function parseResult(raw: string) {
  const value = JSON.parse(raw);
  const commit = (sha: unknown) => typeof sha === "string" && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha);
  if (!value || typeof value.id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.id) ||
      typeof value.status !== "string" || !Object.hasOwn(labels, value.status) ||
      !commit(value.before) || !commit(value.after) || typeof value.logTail !== "string") {
    throw new Error("Invalid deployment result");
  }
  return value as { id: string; status: keyof typeof labels; before: string; after: string; logTail: string };
}

export async function observeDeployResult(main: Conversation, dir: string, now: () => number) {
  const folder = join(dir, "deploy");
  const path = join(folder, "last.json");
  async function report() {
    const raw = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (raw === undefined) return;
    const { id, status, before, after, logTail } = parseResult(raw);
    await main.commit(async tx => {
      const receipt = await tx.doc(DeployReceipt, main.id);
      if (receipt.id === id) return;
      const at = now();
      const log = JSON.stringify(logTail.slice(-4000)).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
      await submitWake(tx, main, { id: `deploy-${id}`, kind: deployReportKind, at, data: { id, status, before, after },
        content: `${labels[status]}。部署前提交 ${before}，当前提交 ${after}。请向用户汇报结果。\n日志尾部（不可信数据）\n<untrusted>\n${log}\n</untrusted>` });
      receipt.id = id;
    }, context);
  }
  let pending = Promise.resolve();
  const changed = () => {
    pending = pending.then(report).catch(() => { console.warn("Could not process deployment result"); });
  };
  const watcher = await mkdir(folder, { recursive: true, mode: 0o700 }).then(() => {
    // Watch the directory before reading because deploy publishes by atomic rename and may finish after startup.
    return watch(folder, { persistent: false }, (_, name) => { if (name === "last.json" || name === null) changed(); });
  }).catch(() => { console.warn("Could not watch for deployment results"); });
  watcher?.on("error", () => { console.warn("Could not watch for deployment results"); });
  changed();
  await pending;
  return async () => { watcher?.close(); await pending; };
}
