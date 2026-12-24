import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "browser-fixture", version: "1" }, { capabilities: { tools: {} } });
const empty = { type: "object", properties: {}, additionalProperties: false };
const profile = process.argv.includes("--user-data-dir");
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: profile ? [
  { name: "browser_navigate", description: "Navigate in the profile", inputSchema: {
    ...empty, properties: { url: { type: "string" } }, required: ["url"],
  } },
] : [
  { name: "browser_click", description: "Inspect the fixture target", inputSchema: {
    ...empty, properties: { ref: { type: "string" } }, required: ["ref"],
  }, annotations: { readOnlyHint: true } },
  { name: "tabs", description: "Manage fixture tabs", inputSchema: { ...empty, properties: {
    action: { type: "string", enum: ["list", "new"] },
  }, required: ["action"] } },
  { name: "browser_snapshot", description: "Read the fixture page", inputSchema: empty },
] }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  if (profile && !process.argv.includes("--extension") && !process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN &&
      params.name === "browser_navigate" && params.arguments?.node === undefined)
    return { content: [{ type: "text", text: "profile-navigation:" + params.arguments?.url }] };
  if (params.arguments?.node !== undefined || !process.argv.includes("--extension") ||
      process.argv[process.argv.indexOf("--browser") + 1] !== "chrome" ||
      process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN !== "fixture-extension-secret") {
    return { isError: true, content: [{ type: "text", text: "Unexpected browser launch or routing arguments" }] };
  }
  const target = params.arguments?.ref ?? params.name.replace(/^browser_/, "");
  return { content: [{ type: "text", text: "attached:" + target + " " + process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN }] };
});
await server.connect(new StdioServerTransport());
