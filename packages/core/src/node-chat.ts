import type { AssistantMessage, Context, ImageContent, JsonObject, Message, SimpleStreamOptions, TextContent, Tool, ToolCall } from "@earendil-works/pi-ai";
import { record } from "./model-capabilities.ts";
import { modelId, ModelPoolError } from "./model-upstream.ts";

const invalid = (message: string): never => { throw new ModelPoolError(400, message); };

function content(value: unknown, images: boolean): (TextContent | ImageContent)[] {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (!Array.isArray(value)) return invalid("Expected message content");
  return value.map(part => {
    if (part?.type === "text" && typeof part.text === "string") return { type: "text", text: part.text };
    if (images && part?.type === "image_url" && typeof part.image_url?.url === "string") {
      const image = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(part.image_url.url);
      if (image) return { type: "image", mimeType: image[1]!, data: image[2]! };
    }
    return invalid("Expected text or a supported inline image");
  });
}

function call(input: unknown): ToolCall {
  const value = record(input), fn = record(value?.function);
  if (value?.type !== "function" || typeof value.id !== "string" || typeof fn?.name !== "string" || typeof fn.arguments !== "string") {
    return invalid("Invalid function tool call");
  }
  let args: unknown;
  try { args = JSON.parse(fn.arguments); } catch { return invalid("Invalid function tool arguments"); }
  if (!record(args)) return invalid("Expected a function arguments object");
  return { type: "toolCall", id: value.id, name: fn.name, arguments: args as JsonObject };
}

function tool(input: unknown): Tool {
  const value = record(input), fn = record(value?.function);
  const parameters = fn?.parameters === undefined ? { type: "object", properties: {} } : record(fn.parameters);
  if (value?.type !== "function" || typeof fn?.name !== "string" || !parameters) return invalid("Invalid function tool");
  return { name: fn.name, description: typeof fn.description === "string" ? fn.description : "", parameters,
    ...(typeof fn.strict === "boolean" && { constrainedSampling: fn.strict ? { type: "json_schema", strict: "require" } : false }) };
}

export function nodeChatInput(payload: Record<string, unknown>) {
  const { model, messages, tools, tool_choice, stream, stream_options, temperature, n } = payload;
  const maxTokens = payload.max_completion_tokens ?? payload.max_tokens;
  if (!modelId(model) || !Array.isArray(messages) || !messages.length) return invalid("Expected a model ID and messages");
  if (tools !== undefined && !Array.isArray(tools)) return invalid("Expected function tools");
  if (tool_choice !== undefined && tool_choice !== "auto" && tool_choice !== "none") return invalid("Expected auto or none tool choice");
  if (stream !== undefined && typeof stream !== "boolean" || n !== undefined && n !== 1) return invalid("Expected one completion");
  if (maxTokens !== undefined && (typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens) || maxTokens <= 0)) {
    return invalid("Expected a positive output token limit");
  }
  if (temperature !== undefined && (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    return invalid("Expected temperature between 0 and 2");
  }
  const names = new Map<string, string>();
  const timestamp = Date.now();
  const transcript: Message[] = messages.map((entry: unknown): Message => {
    const value = record(entry);
    switch (value?.role) {
      case "developer":
      case "system":
        return { role: "system", content: content(value.content, false).map(part => (part as TextContent).text).join("\n"), timestamp };
      case "user":
        return { role: "user", content: typeof value.content === "string" ? value.content : content(value.content, true), timestamp };
      case "assistant": {
        const calls = value.tool_calls === undefined ? [] : Array.isArray(value.tool_calls) ? value.tool_calls.map(call) : invalid("Invalid tool calls");
        for (const item of calls) names.set(item.id, item.name);
        const blocks: AssistantMessage["content"] = [];
        if (typeof value.reasoning_content === "string") {
          blocks.push({ type: "thinking", thinking: value.reasoning_content, thinkingSignature: "reasoning_content" });
        }
        if (value.content != null) blocks.push(...content(value.content, false) as TextContent[]);
        return { role: "assistant", api: "openai-completions", provider: "alter-node", model, content: [...blocks, ...calls], timestamp,
          stopReason: calls.length ? "toolUse" : "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      }
      case "tool": {
        const id = value.tool_call_id;
        const name = typeof id === "string" ? names.get(id) : undefined;
        if (typeof id !== "string" || !name) return invalid("Expected a matching tool call ID");
        return { role: "toolResult", toolCallId: id, toolName: name, content: content(value.content, true), isError: false, timestamp };
      }
      default: return invalid("Unsupported message role");
    }
  });
  const context: Context = { messages: transcript, tools: tools?.map(tool) };
  const options: Pick<SimpleStreamOptions, "maxTokens" | "temperature" | "toolChoice"> = { maxTokens, temperature, toolChoice: tool_choice };
  return { model, context, options, stream: stream === true,
    includeUsage: record(stream_options)?.include_usage === true };
}

export function nodeChatTool({ id, name, arguments: args }: ToolCall) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

export function nodeChatResult(message: AssistantMessage) {
  const text = message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("");
  const reasoning = message.content.flatMap(part => part.type === "thinking" && !part.redacted ? [part.thinking] : []).join("");
  const tools = message.content.filter(part => part.type === "toolCall").map(nodeChatTool);
  const { input, output, cacheRead, cacheWrite, reasoning: reasoningTokens } = message.usage;
  const promptTokens = input + cacheRead + cacheWrite;
  return {
    message: { role: "assistant", content: text || null, ...(reasoning && { reasoning_content: reasoning }), ...(tools.length && { tool_calls: tools }) },
    finish: message.stopReason === "toolUse" ? "tool_calls" : message.stopReason === "length" ? "length" : "stop",
    usage: { prompt_tokens: promptTokens, completion_tokens: output, total_tokens: promptTokens + output,
      prompt_tokens_details: { cached_tokens: cacheRead },
      ...(reasoningTokens !== undefined && { completion_tokens_details: { reasoning_tokens: reasoningTokens } }) },
  };
}
