import { MemoryInbox } from "./memory-inbox.ts";
import { conversationDoc, ROOT_CONVERSATION_ID, type Tx } from "./runtime.ts";

export type PreferenceSettings = {
  heartbeatBias: number;
  triagePreference: Record<string, "now" | "digest" | "silent">; permissionNotes: Record<string, string>;
};
export const triageScope = (source: string, category?: string) => category ? JSON.stringify([source, category]) : source;
export const Preferences = conversationDoc<PreferenceSettings>("feedback-settings", () => ({
  heartbeatBias: 1, triagePreference: {}, permissionNotes: {},
}));
export const Interaction = conversationDoc<{ at?: number }>("user-interaction", () => ({}));
export async function interacted(tx: Tx, at: number) {
  const state = await tx.doc(Interaction, ROOT_CONVERSATION_ID);
  state.at = Math.max(state.at ?? at, at);
}

export const day = 86_400_000;
export async function lastInteraction(tx: Tx) {
  return Math.max((await tx.doc(Interaction, ROOT_CONVERSATION_ID)).at ?? -Infinity,
    (await tx.doc(MemoryInbox, ROOT_CONVERSATION_ID)).lastUserAt ?? -Infinity);
}
