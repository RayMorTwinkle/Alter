import { obj, str } from "@earendil-works/pi-schema";
import type { Capability } from "./capabilities.ts";
import { defineExtension, defineTool, reply } from "./runtime.ts";

// CLI and offline examples only. The Brain disables these tools.
export const demoManifests: Capability[] = [
  { id: "calendar", summary: "calendar（示例日历，仅标题）", actions: [
    { name: "list", effect: "read" }, { name: "create", effect: "write" },
    { name: "update", effect: "write" },
  ] },
  { id: "notes", summary: "notes（示例笔记 welcome）", actions: [{ name: "read", effect: "read" }] },
  { id: "outbox", summary: "outbox（模拟发送）", actions: [{ name: "send", effect: "write" }] },
];

export function createDemoCapabilities(activeDemos = demoManifests) {
  const calendar = new Map<string, string>();
  const notes = new Map<string, string>([["welcome", "Remember the planning meeting."]]);
  const outbox: string[] = [];
  const tools = [
    defineTool({
      name: "calendar_list", description: "List calendar events with their IDs.", parameters: obj({}),
      replay: "safe", execute: async () => reply(JSON.stringify(Object.fromEntries(calendar))),
    }),
    defineTool({
      name: "calendar_create", description: "Create an event and return its ID.", parameters: obj({ title: str() }),
      execute: async ({ title }, api) => {
        const id = `event-${api.taskId}`;
        calendar.set(id, title);
        return reply(id);
      },
    }),
    defineTool({
      name: "calendar_update", description: "Rename an existing event.", parameters: obj({ id: str(), title: str() }),
      execute: async ({ id, title }) => {
        if (!calendar.has(id)) return reply("Unknown event", true);
        calendar.set(id, title);
        return reply(id);
      },
    }),
    defineTool({
      name: "notes_read", description: "Read a note by ID.", parameters: obj({ id: str() }), replay: "safe",
      execute: async ({ id }) => reply(notes.get(id) ?? "Unknown note", !notes.has(id)),
    }),
    defineTool({
      name: "outbox_send", description: "Record a message in the demo outbox.", parameters: obj({ message: str() }),
      execute: async ({ message }) => {
        outbox.push(message);
        return reply("Recorded in outbox");
      },
    }),
  ].filter(tool => activeDemos.some(cap => cap.actions.some(action => tool.name === `${cap.id}_${action.name}`)));
  return { calendar, notes, outbox, tools, extension: defineExtension({ name: "alter.capabilities", tools }) };
}
