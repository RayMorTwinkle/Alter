import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

export function calendarCall(action: "list" | "create" | "delete", args: Record<string, unknown>) {
  const json = JSON.stringify(args).replaceAll("'", "'\\''");
  return fauxAssistantMessage(fauxToolCall("brain_bash", { command: `cal ${action} --full --json '${json}'` }), { stopReason: "toolUse" });
}

export const approveCalendarShell = (request: import("@alter/core").PermissionRequest) =>
  request.tool === "brain_bash" && request.commandLine?.startsWith("cal ") === true;
