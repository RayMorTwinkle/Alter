import { piGatewayModelIds, piSessions, sessionDirectory, startPi } from "../adapters/pi.ts";
import { apiVersion, modelSetting, pathSetting, type ExecutorPlugin, type ReadContext } from "../executor-plugin.ts";
import { cliProbe, ready, setup } from "../executor-probe.ts";
import { atMs, findTranscript, object, str, Transcript, transcriptLocation } from "../session-transcript.ts";

async function piMessages(rows: AsyncIterable<Record<string, unknown>>, log: Transcript) {
  const entries = new Map<string, Record<string, unknown>>();
  let leaf: Record<string, unknown> | undefined;
  for await (const row of rows) {
    if (typeof row.id === "string") {
      entries.set(row.id, row);
      leaf = row;
    } else if (row.type === "message") { // Older pi logs predate the session tree.
      log.message(object(row.message), atMs(row.timestamp));
    }
  }
  const branch = [];
  while (leaf) {
    branch.push(leaf);
    entries.delete(str(leaf.id));
    leaf = entries.get(str(leaf.parentId));
  }
  for (const row of branch.reverse()) {
    const message = object(row.message);
    if (row.type === "message") log.message(message, atMs(message.timestamp) ?? atMs(row.timestamp));
  }
}

function read(context: ReadContext) {
  const { dir, roots, sessionId, metadataOnly } = context;
  return findTranscript(context, [sessionDirectory(dir)], 0, name => name.endsWith(".jsonl"), async rows => {
    for await (const row of rows) {
      if (row.type !== "session" || row.id !== sessionId) break;
      const location = transcriptLocation(roots, row.cwd);
      if (metadataOnly) return { ...location, items: [] };
      const log = new Transcript();
      await piMessages(rows, log);
      return { ...location, items: log.items };
    }
  });
}

export const pi: ExecutorPlugin = {
  apiVersion, id: "pi", name: "pi", version: "1.0.0", command: "pi", settings: [{ ...modelSetting, refreshInventory: true }, pathSetting],
  detect: cliProbe("pi", async ({ config, brain, model, signal }) => {
    const models = config && await piGatewayModelIds(config, brain, signal);
    if (!models?.length) return setup("没有可用模型");
    if (model && !models.includes(model)) return { ...setup("固定模型不在网关可用模型列表中"), models };
    return { ...ready, models };
  }, { setupError: failure => "没有可用模型（网关模型列表" + failure + "）" }),
  start: (task, sink, { dir, config }) => startPi(task, sink, dir, config),
  sessions: {
    async list({ dir, signal, add, results }) {
      for await (const row of piSessions(dir, signal)) await add(row);
      return results();
    },
    read,
  },
  preserveFailureText: true,
};
