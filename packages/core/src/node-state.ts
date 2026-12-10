import { harnessIdPattern, type ApprovalAnswer, type HarnessId, type TaskStart } from "@alter/node-protocol";
import { compile, str } from "@earendil-works/pi-schema";
import { conversationDoc } from "./runtime.ts";

const harnessOrder: readonly HarnessId[] = ["pi", "claude-code", "codex", "opencode", "dsh"];
export const isBuiltinHarness = (id: HarnessId) => harnessOrder.includes(id);
export function harnessPriority(id: HarnessId) {
  const index = harnessOrder.indexOf(id);
  return index < 0 ? harnessOrder.length : index;
}
export const harnessSchema = str({ pattern: harnessIdPattern, minLength: 1, maxLength: 48 });
export const validHarness = compile(harnessSchema);
export type NodeRunner = { node: string; harness: HarnessId; session?: string; reason?: string;
  /** Older records omit picked and count as automatic selections. */
  picked?: "auto" | "explicit";
};
export type NodeRun = {
  ackSeq: number;
  start: TaskStart;
  stopping?: true;
  messages: { id: string; text: string; sent?: true }[];
  approvals: Record<string, { answer?: ApprovalAnswer }>;
  latestText?: string;
  latestTool?: { name: string; arguments: string };
  artifacts?: string[];
};
export const NodeRuns = conversationDoc<{ byId: Record<string, NodeRun> }>("node-runs", () => ({ byId: {} }));
