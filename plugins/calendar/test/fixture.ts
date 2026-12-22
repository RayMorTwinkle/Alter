import { agendaIndex, contractTools, reply, type AlterPlugin } from "@alter/core";
import { createContext, type AgendaEvent, type Manifest, type Json } from "@alter/plugin-sdk";
import manifest from "../alter-plugin.json" with { type: "json" };
import create from "../src/index.ts";
export { calendarWeb } from "@alter/core";

export function createCalendarPlugin({ dataDir, timeZone, now = Date.now }: { dataDir: string; timeZone: string; now?: () => number }) {
  const plugin = create(), index = agendaIndex(timeZone, now), lifetime = new AbortController();
  const context = () => createContext({ pluginId: manifest.id, nodeId: null, dataDir, timeZone, now }, lifetime.signal, async (method, params) => {
    if (method !== "publishAgenda") throw Error(method);
    index.replace((params as { items: AgendaEvent[] }).items);
  });
  const ctx = context();
  return {
    ...index,
    ...contractTools(manifest.id, manifest as unknown as Manifest, name => async (args, api) =>
      reply(JSON.stringify(await plugin.tools![name]!(args as Record<string,Json>, {
        ...ctx, callId: JSON.stringify([manifest.id,String(api.conversationId),String(api.taskId)]),
      })))),
    async describe(input, _state) {
      return await plugin.describe?.(input as Parameters<NonNullable<typeof plugin.describe>>[0], ctx) as Record<string,string> | undefined;
    },
    async start(_host) {
      await plugin.init?.(ctx);
      return async () => { await plugin.close?.(); };
    },
  } satisfies AlterPlugin & typeof index;
}
