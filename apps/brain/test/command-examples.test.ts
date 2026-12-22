import { expect, it } from "vitest";
import { commandExampleArguments, context, withStrictToolArguments } from "@alter/core";
import { createCalendarPlugin } from "@alter/plugin-calendar/test";
import { createFeishuConnector } from "@alter/plugin-feishu/test/fixture";
import { setup } from "./web-fixture.ts";

it("validates generated help examples through each tool's actual argument preparation", async () => {
  const { app, dir } = await setup();
  const calendar = createCalendarPlugin({ dataDir: dir, timeZone: app.timeZone });
  const { plugin } = createFeishuConnector({ dataDir: dir,
    config: { appId: "example", appSecret: "example", domain: "feishu", redirectUri: "" } });
  const tested: string[] = [];
  for (const { command, tools } of [app.scheduler, calendar, plugin]) {
    const subs = await app.main.commit(tx => command!.subcommands(tx), context);
    for (const sub of subs) {
      const tool = tools.find(t => t.name === sub.tool)!;
      const args = commandExampleArguments(sub);
      expect(() => withStrictToolArguments(tool).prepareArguments!(args), sub.tool).not.toThrow();
      tested.push(sub.tool);
    }
  }
  expect(tested).toEqual(expect.arrayContaining(["calendar_update", "feishu_send", "schedule_set"]));
});
