import { selectorIssue, type AgendaEvent, type Manifest } from "@alter/plugin-sdk";
import { calendarTime } from "@alter/plugin-sdk/calendar-time";
import type { AlterPlugin } from "./capabilities.ts";
import { createPluginCommand } from "./commands.ts";
import { withStrictToolArguments } from "./tool-validation.ts";
import type { ToolRegistration } from "./runtime.ts";
import type { PluginWebExtensions } from "./plugin-web.ts";

export function contractTools(id: string, manifest: Manifest, execute: (name: string) => ToolRegistration["execute"]) {
  const capability = { id, ...(manifest.summary && { summary: manifest.summary }),
    actions: manifest.tools.map(({ name, effect }) => ({ name, effect })) };
  const tools = manifest.tools.map(t => {
    const tool: ToolRegistration = { name: id + "_" + t.name, description: t.description,
      parameters: t.inputSchema, ...(t.replay && { replay: t.replay }), execute: execute(t.name) };
    if (t.selector) return withStrictToolArguments(tool, args => selectorIssue(t.selector!, args as object));
    const rule = t.requireAny;
    return rule ? withStrictToolArguments(tool, args => rule.keys.some(key => Object.hasOwn(args as object, key)) ? undefined : rule.message) : tool;
  });
  const command = manifest.command && createPluginCommand({ ...manifest.command, capability, tools });
  return { capability, tools, command } satisfies AlterPlugin;
}

export function agendaIndex(timeZone: string, now: () => number) {
  const time = calendarTime(timeZone);
  const listeners = new Set<(id: string) => void>();
  let events: Map<string, AgendaEvent> | undefined;
  function subscribe(fn: (id: string) => void) {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }
  function agenda(days = 7) {
    const from = time.midnight(now()), until = time.midnight(from, days);
    return [...events?.values() ?? []].filter(e => e.end > from && e.start < until).sort((a,b) => a.start - b.start);
  }
  return { timeZone, agenda, subscribe,
    scheduleEvents: { subscribe, get(id: string) {
      if (!events) throw Error("Agenda has not been published");
      return events.get(id);
    } },
    get ready() { return !!events; },
    replace(rows: AgendaEvent[]) {
      const old = events;
      events = new Map(rows.map(e => [e.id,e]));
      for (const id of new Set([...old?.keys() ?? [], ...events.keys()])) {
        if (JSON.stringify(old?.get(id)) !== JSON.stringify(events.get(id))) for (const fn of listeners) fn(id);
      }
    },
  };
}

export function calendarWeb(calendar: { timeZone: string; agenda(): unknown[]; subscribe(listener: () => void): () => void }): PluginWebExtensions {
  const snapshot = () => ({ timeZone: calendar.timeZone, events: calendar.agenda() });
  return { routes: [{ method: "GET", path: "/api/calendar", handle: ({ json }) => json(200, snapshot()) }],
    sse: [{ event: "calendar", onConnect: false, snapshot, subscribe: cb => calendar.subscribe(cb), cleared: { timeZone: calendar.timeZone, events: [] } }] };
}
