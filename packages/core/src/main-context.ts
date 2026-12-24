import { defaultTimeZone, inputClock } from "./clock.ts";
import type { createMainInterruption } from "./main-interruption.ts";
import { conversationDoc, type ConversationHandle, type Tx } from "./runtime.ts";

const key = Symbol("mainContext");
type MainContext = {
  clock: ReturnType<typeof inputClock>;
  now: () => number;
  interrupt: ReturnType<typeof createMainInterruption>["prepare"];
};

export function bindMain(main: ConversationHandle, context: MainContext) {
  Object.defineProperty(main, key, { value: context });
}

export function mainContext(main: ConversationHandle) {
  return (main as ConversationHandle & { [key]?: MainContext })[key];
}

// Worker APIs return fresh handles for the root. They supply the timestamp but need the host's zone.
export const MainZone = conversationDoc("main-zone", () => ({ timeZone: defaultTimeZone }));
export async function inputTime(tx: Tx, main: ConversationHandle, at: number) {
  const clock = mainContext(main)?.clock ?? inputClock((await tx.doc(MainZone, main.id)).timeZone);
  return clock(at).time;
}
