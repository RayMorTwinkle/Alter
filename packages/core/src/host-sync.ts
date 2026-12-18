import type { SyncInput, SyncSnapshot } from "@alter/node-protocol";
import { conversationDoc, ROOT_CONVERSATION_ID, type Tx } from "./runtime.ts";

// Store encoded documents so neither plugin keys nor nested JSON enter the durable proxy as paths.
type Row = { pluginId: string; version: number; json: string };
const Documents = conversationDoc<{ rows: Row[] }>("plugin-sync", () => ({ rows: [] }));
const rows = async (tx: Tx) => (await tx.doc(Documents, ROOT_CONVERSATION_ID)).rows;

export async function forgetDocuments(tx: Tx, id: string) {
  const all = await rows(tx);
  const index = all.findIndex(row => row.pluginId === id);
  if (index >= 0) all.splice(index, 1);
}

export async function syncDocuments(tx: Tx, pluginId: string, input: SyncInput,
  admit: (error?: string) => Promise<string | undefined>) {
  const all = await rows(tx);
  const row = all.find(r => r.pluginId === pluginId);
  const previous = row?.json ?? "{}";
  const documents: SyncSnapshot["documents"] = JSON.parse(previous);
  if (input.op === "set") Object.defineProperty(documents, input.key, { value: input.value, enumerable: true });
  if (input.op === "delete") delete documents[input.key];
  const json = JSON.stringify(documents);
  const full = Object.keys(documents).length > 64 || Buffer.byteLength(json) > 32768;
  const error = await admit(full ? "storage_exceeded" : undefined);
  if (error) return { error } as const;
  const changed = previous !== json;
  const version = (row?.version ?? 0) + Number(changed);
  if (changed) {
    if (row) Object.assign(row, { version, json });
    else all.push({ pluginId, version, json });
  }
  return { changed, snapshot: { version, documents } } as const;
}
