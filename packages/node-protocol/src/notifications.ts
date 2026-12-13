export type JsonArg = string | number | boolean | null | JsonArg[] | { [key: string]: JsonArg };
export type NativeNotificationAction = {
  id: string;
  label: string;
  style?: "primary" | "danger" | "default";
  keepOpen?: boolean;
  disabled?: boolean;
} & (
  | { type: "invoke"; invoke: { nodeId: string; pluginId: string; tool: string; args?: Record<string, JsonArg> } }
  | { type: "stream"; stream: StreamTarget }
);
export type StreamTarget = { nodeId: string; pluginId: string; streamId: string; codec: string };
export type NativeNotification = {
  id: string; title: string; body?: string; at: number; ongoing?: boolean; expiresAt?: number;
  source: string; state?: Record<string, JsonArg>; nodeId?: string; actions?: NativeNotificationAction[];
};
export type NotificationsSync = { type: "notifications.sync"; items: NativeNotification[] };
