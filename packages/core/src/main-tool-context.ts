import { isDeepStrictEqual } from "node:util";
import { contentText, type Message } from "@earendil-works/pi-ai";

export const repeatedToolFailure = "相同工具和参数已多次失败，请根据错误改用其他方法。";
const loopStopNotice = /^Agent\s*连续\s*\d+\s*次调用了同一个工具[^\n]*这一轮没有发出/u;
const loopStopCalls = 9;

function exchange(messages: readonly Message[], index: number) {
  const assistant = messages[index], result = messages[index + 1];
  if (assistant?.role !== "assistant" || result?.role !== "toolResult") return;
  const calls = assistant.content.filter(part => part.type === "toolCall");
  const call = calls[0];
  if (calls.length !== 1 || !call || result.toolCallId !== call.id || result.toolName !== call.name) return;
  const prose = assistant.content.flatMap(part => part.type === "text" && part.text.trim() ? [part.text] : []);
  const last = result.content.at(-1);
  const guided = result.isError && last?.type === "text" && last.text === repeatedToolFailure;
  return { assistant, call, result, prose, guided, content: guided ? result.content.slice(0, -1) : result.content };
}

// Use only for the compaction summary so live requests retain their cached prefix.
export function collapseMainToolRuns(messages: readonly Message[]) {
  const lastInput = messages.findLastIndex(message => message.role === "user");
  const context: Message[] = [];
  for (let i = 0; i < messages.length;) {
    const first = exchange(messages, i);
    if (!first) {
      context.push(messages[i++]!);
      continue;
    }
    let end = i + 2;
    let guided = first.guided;
    for (let next = exchange(messages, end); next; next = exchange(messages, end)) {
      if (next.call.name !== first.call.name || next.result.isError !== first.result.isError ||
          !isDeepStrictEqual(next.call.arguments, first.call.arguments) || !isDeepStrictEqual(next.content, first.content) ||
          !isDeepStrictEqual(next.prose, first.prose)) break;
      guided ||= next.guided;
      end += 2;
    }
    const repeats = (end - i) / 2 - 1;
    if (repeats < (i > lastInput ? 2 : 1)) {
      context.push(...messages.slice(i, end));
    } else {
      let after = end;
      while (messages[after]?.role === "system") after++;
      const boundary = messages[after];
      const stopped = boundary?.role === "assistant" && loopStopNotice.test(contentText(boundary.content));
      // Some older runs have the stop notice only in the UI. Their history ends at the receipts.
      const endedAtLoop = repeats + 1 >= loopStopCalls && boundary?.role === "user";
      const reason = stopped ? "，已被循环保护停止" : endedAtLoop ? "，上一轮在此结束" : "";
      const note = `（以上调用又重复了 ${repeats} 次，结果相同${reason}。）\n[循环保护] 请根据工具结果改用其他方法，只有相关条件变化后才重试相同工具和参数。`;
      context.push(first.assistant, { ...first.result, content: [...first.content,
        ...(guided ? [{ type: "text" as const, text: repeatedToolFailure }] : []), { type: "text", text: note }] });
    }
    i = end;
  }
  return context;
}
