/** Live reads are requested from the selected device; the Brain does not mirror its SMS database. */
export type PhoneCategory = "verification" | "marketing" | "other";
export type PhoneQuery = { number?: string; query?: string; since?: number; before?: number; cursor?: string; limit?: number };
export type PhoneResource = "sms" | "calls" | "contacts";
export const phoneActions = {
  sms: "phone_send_sms", call: "phone_dial", hangup: "phone_hangup", answer: "phone_answer", silence: "phone_silence",
} as const;
export type PhoneOperation = keyof typeof phoneActions;
export type PhoneActionTool = typeof phoneActions[PhoneOperation];
export function emptyPhoneAction(op: string) {
  return op === "hangup" || op === "answer" || op === "silence";
}
export type PhoneContact = { id: string; name: string; number: string };
export type ContactQuery = Pick<PhoneQuery, "number" | "query" | "cursor" | "limit">;
export type PhoneSendSms = { number: string; body: string; subscriptionId?: number };
export type PhoneReceipt = { status: "submitted" | "ok"; message: string };
export type SmsQuery = PhoneQuery & { category?: PhoneCategory };
export type PhoneSms = { id: string; number: string; body: string; at: number; direction: "incoming" | "outgoing";
  category: PhoneCategory; code?: string; read: boolean; subscriptionId: number };
export type PhoneCall = { id: string; number: string; at: number; name?: string; duration: number;
  category: "incoming" | "outgoing" | "missed" | "voicemail" | "rejected" | "blocked" | "other" };
export type PhonePage<T> = { status: "ok" | "empty"; message: string; items: T[]; nextCursor?: string };
export type JsonArg = string | number | boolean | null | JsonArg[] | { [key: string]: JsonArg };
export type NativeNotificationAction = {
  id: string;
  label: string;
  style?: "primary" | "danger" | "default";
  keepOpen?: boolean;
  disabled?: boolean;
  invoke: { nodeId: string; pluginId: string; tool: string; args?: Record<string, JsonArg> };
};
export type NativeNotification = {
  id: string; title: string; body?: string; at: number; ongoing?: boolean; expiresAt?: number;
  source?: string; nodeId?: string; actions?: NativeNotificationAction[];
};
export type NotificationsSync = { type: "notifications.sync"; items: NativeNotification[] };

function validCursor(resource: PhoneResource, cursor: string) {
  return (resource === "contacts" ? /^0@\d+$/ : /^\d+@\d+$/).test(cursor);
}

export function validPhoneOperation(op: PhoneOperation, input: Record<string, unknown>) {
  if (emptyPhoneAction(op)) return Object.keys(input).length === 0;
  const { number, body, subscriptionId } = input;
  if (typeof number !== "string" || !/^\+?[0-9][0-9 ()-]{1,30}$/.test(number) || number.replace(/\D/g, "").length < 2) return false;
  if (op === "call") return Object.keys(input).length === 1;
  return Object.keys(input).every(k => ["number", "body", "subscriptionId"].includes(k)) &&
    typeof body === "string" && body.trim().length > 0 && body.length <= 4000 &&
    (subscriptionId === undefined || typeof subscriptionId === "number" && Number.isInteger(subscriptionId) &&
      subscriptionId >= 0 && subscriptionId < 2147483647);
}

export function validPhoneQuery(value: Record<string, unknown>, resource: PhoneResource): boolean {
  return Object.entries(value).every(([key, v]) => {
    if (key === "number" || key === "query" || key === "cursor") return typeof v === "string" && v.length > 0 && v.length <= 512 &&
      (key !== "cursor" || validCursor(resource, v));
    if (key === "since" || key === "before") return resource !== "contacts" && typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
    if (key === "limit") return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 100;
    return resource === "sms" && key === "category" && ["verification", "marketing", "other"].includes(v as string);
  });
}
export function validPhonePage(value: unknown, resource: PhoneResource): value is PhonePage<PhoneSms | PhoneCall | PhoneContact> {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return ["ok", "empty"].includes(v.status as string) && typeof v.message === "string" &&
    (v.nextCursor === undefined || typeof v.nextCursor === "string" && validCursor(resource, v.nextCursor)) &&
    Array.isArray(v.items) && v.items.length <= 100 && v.items.every((item: unknown) => {
      if (!item || typeof item !== "object") return false;
      const row = item as Record<string, unknown>;
      if (resource === "contacts") return typeof row.id === "string" && typeof row.name === "string" && typeof row.number === "string";
      return typeof row.id === "string" && typeof row.number === "string" && typeof row.at === "number" &&
        Number.isSafeInteger(row.at) && row.at >= 0 && (resource === "sms"
          ? ["verification", "marketing", "other"].includes(row.category as string) && typeof row.body === "string" &&
            ["incoming", "outgoing"].includes(row.direction as string) && typeof row.read === "boolean" &&
            typeof row.subscriptionId === "number" && (row.code === undefined || typeof row.code === "string")
          : ["incoming", "outgoing", "missed", "voicemail", "rejected", "blocked", "other"].includes(row.category as string) &&
            typeof row.duration === "number" && row.duration >= 0 && (row.name === undefined || typeof row.name === "string"));
    });
}
