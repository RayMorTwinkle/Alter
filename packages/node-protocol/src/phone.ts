/** Live reads are requested from the selected device; the Brain does not mirror its SMS database. */
export type PhoneCategory = "verification" | "marketing" | "other";
export type PhoneQuery = { number?: string; query?: string; since?: number; before?: number; cursor?: string; limit?: number };
export type SmsQuery = PhoneQuery & { category?: PhoneCategory };
export type PhoneSms = { id: string; number: string; body: string; at: number; direction: "incoming" | "outgoing";
  category: PhoneCategory; code?: string; read: boolean; subscriptionId: number };
export type PhoneCall = { id: string; number: string; at: number; name?: string; duration: number;
  category: "incoming" | "outgoing" | "missed" | "voicemail" | "rejected" | "blocked" | "other" };
export type PhonePage<T> = { status: "ok" | "empty"; message: string; items: T[]; nextCursor?: string };
export type NativeNotification = { id: string; title: string; body?: string; at: number; ongoing?: boolean; expiresAt?: number };
export type NotificationsSync = { type: "notifications.sync"; items: NativeNotification[] };

export function validPhoneQuery(value: Record<string, unknown>, sms: boolean): boolean {
  return Object.entries(value).every(([key, v]) => {
    if (key === "number" || key === "query" || key === "cursor") return typeof v === "string" && v.length > 0 && v.length <= 512 &&
      (key !== "cursor" || /^\d+@\d+$/.test(v));
    if (key === "since" || key === "before") return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
    if (key === "limit") return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 100;
    return sms && key === "category" && ["verification", "marketing", "other"].includes(v as string);
  });
}
export function validPhonePage(value: unknown, sms: boolean): value is PhonePage<PhoneSms | PhoneCall> {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return ["ok", "empty"].includes(v.status as string) && typeof v.message === "string" &&
    (v.nextCursor === undefined || typeof v.nextCursor === "string" && /^\d+@\d+$/.test(v.nextCursor)) &&
    Array.isArray(v.items) && v.items.length <= 100 && v.items.every((item: unknown) => {
      if (!item || typeof item !== "object") return false;
      const row = item as Record<string, unknown>;
      return typeof row.id === "string" && typeof row.number === "string" && typeof row.at === "number" &&
        Number.isSafeInteger(row.at) && row.at >= 0 && (sms
          ? ["verification", "marketing", "other"].includes(row.category as string) && typeof row.body === "string" &&
            ["incoming", "outgoing"].includes(row.direction as string) && typeof row.read === "boolean" &&
            typeof row.subscriptionId === "number" && (row.code === undefined || typeof row.code === "string")
          : ["incoming", "outgoing", "missed", "voicemail", "rejected", "blocked", "other"].includes(row.category as string) &&
            typeof row.duration === "number" && row.duration >= 0 && (row.name === undefined || typeof row.name === "string"));
    });
}
