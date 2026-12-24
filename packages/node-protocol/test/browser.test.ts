import { expect, it } from "vitest";
import { browserSelection, parseBrowserManagement, parseBrowserRequest, parseBrowserSelection } from "../src/browser.ts";

it("parses profile selections for the setup tool, node config and YAML overrides", () => {
  const selection = { backend: "profile", browser: "msedge" } as const;
  const use = { action: "use_profile", browser: "msedge" } as const;
  const configure = { action: "configure", ...selection, extensionToken: null } as const;
  const override = { action: "set_override", selection } as const;
  expect(parseBrowserSelection(selection)).toEqual(selection);
  expect(parseBrowserManagement(use)).toEqual(use);
  expect(parseBrowserRequest(use)).toEqual(use);
  expect(parseBrowserRequest(configure)).toEqual(configure);
  expect(parseBrowserRequest(override)).toEqual(override);
  expect(browserSelection(use)).toEqual(selection);
  expect(browserSelection(configure)).toEqual(selection);
});

it.each([undefined, "../chrome", "/Applications/Chrome", 123])("rejects an invalid profile browser ID (%s)", browser => {
  const selection = { backend: "profile", browser };
  expect(parseBrowserSelection(selection)).toBeUndefined();
  expect(parseBrowserRequest({ action: "use_profile", browser })).toBeUndefined();
  expect(parseBrowserRequest({ action: "set_override", selection })).toBeUndefined();
});
