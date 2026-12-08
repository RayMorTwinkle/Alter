import { context, defineDocFamily, type AlterApp } from "@alter/core";

export type MessageReceipt = { chatId: string; taskId?: string; notificationId?: string; heartbeatId?: string; feedbackCard?: "full" | "compact" };
type ReceiptTx = Parameters<Parameters<AlterApp["main"]["commit"]>[0]>[0];
const Messages = defineDocFamily<{ receipt?: MessageReceipt }, null>({ kind: "alter.feishu-message", version: 1, family: true,
  scope: "session", initial: () => ({}), checkpointWhen: () => false });

export async function rememberMessage(tx: ReceiptTx, id: string, receipt: MessageReceipt) {
  (await tx.doc(Messages, id, null)).receipt = receipt;
}

export async function findMessage(app: AlterApp, id: string) {
  return (await app.harness.snapshot(Messages, id, context))?.receipt;
}
