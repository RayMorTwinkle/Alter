import { parseApprovalDecision, type ApprovalDecision, type Notification } from "@alter/core";
import { Client, Domain, EventDispatcher, LoggerLevel, WSClient } from "@larksuiteoapi/node-sdk";
import type { FeishuResource } from "./download.ts";
import type { FeishuConfig } from "./config.ts";

export type FeishuMessage = {
  id: string; openId?: string; chatId: string; chatType: string; type: string;
  text?: string; content?: string; parentId?: string; at: number;
};
type CardAction = { openId?: string; messageId?: string; requestId?: string; decision?: ApprovalDecision;
  feedbackId?: string; operation?: "answer" | "skip" | "more"; form?: Record<string, unknown>;
  notificationId?: string; feedback?: Notification["feedback"] };
type Toast = { toast: { type: "success" | "error" | "info"; content: string } };
export type FeishuHandlers = {
  message(message: FeishuMessage): Promise<void>;
  action(action: CardAction): Promise<Toast>;
};
export type FeishuTransport = {
  start(handlers: FeishuHandlers): Promise<void>;
  sendText(chatId: string, text: string): Promise<string | void>;
  sendMarkdown(chatId: string, text: string): Promise<string | void>;
  sendCard(chatId: string, card: object, uuid: string): Promise<string>;
  updateCard(messageId: string, card: object): Promise<void>;
  react(messageId: string, emoji: string): Promise<void>;
  download?(id: string, key: string, type: "file" | "image"): Promise<FeishuResource>;
  sendFile?(recipient: string, name: string, type: string, bytes: Buffer): Promise<string | void>;
  close(): Promise<void>;
};

type RawAction = {
  operator?: { open_id?: string }; context?: { open_message_id?: string };
  action?: { value?: { requestId?: unknown; allow?: unknown; decision?: unknown; feedbackId?: unknown; operation?: unknown;
    notificationId?: unknown; feedback?: unknown }; form_value?: Record<string, unknown> };
};

export function dispatcher(handlers: FeishuHandlers) {
  return new EventDispatcher({ loggerLevel: LoggerLevel.warn }).register({
    "im.message.receive_v1": ({ sender, message }) => {
      let text: string | undefined;
      if (message.message_type === "text") {
        const parsed = JSON.parse(message.content)?.text;
        if (typeof parsed === "string") {
          // Match whole SDK placeholders so @_user_1 also works alongside @_user_10.
          const mentions = new Set(message.mentions?.map(mention => mention.key));
          text = parsed.replace(/@_user_\d+/g, key => mentions.has(key) ? "" : key).trim();
        }
      }
      return handlers.message({ id: message.message_id, openId: sender.sender_type === "user" ? sender.sender_id?.open_id : undefined,
        chatId: message.chat_id, chatType: message.chat_type, type: message.message_type, text,
        ...(message.parent_id && { parentId: message.parent_id }),
        ...(message.message_type !== "text" && { content: message.content }),
        at: Number(message.create_time) || Date.now() });
    },
    "card.action.trigger": ({ operator, context, action }: RawAction) => {
      const value = action?.value;
      if (typeof value?.notificationId === "string" && (value.feedback === "useful" || value.feedback === "useless")) {
        return handlers.action({ openId: operator?.open_id, messageId: context?.open_message_id,
          notificationId: value.notificationId, feedback: value.feedback });
      }
      if (typeof value?.feedbackId === "string" && (value.operation === "answer" || value.operation === "skip" || value.operation === "more")) {
        return handlers.action({ openId: operator?.open_id, messageId: context?.open_message_id,
          feedbackId: value.feedbackId, operation: value.operation, form: action?.form_value });
      }
      return handlers.action({ openId: operator?.open_id, messageId: context?.open_message_id,
        requestId: typeof value?.requestId === "string" ? value.requestId : undefined,
        decision: value?.decision !== undefined ? parseApprovalDecision(value.decision) : typeof value?.allow === "boolean" ? (value.allow ? "once" : "deny") : undefined });
    },
  });
}

const postMaxBytes = 30_000;
const tablePipe = /(?<!\\)(?:\\\\)*\|/;
const blockStart = /^(?: {4}| {0,3}(?:\t|~{3,}|`{3,}|>|#{1,6}(?:\s|$)|(?:[-+*]|\d{1,9}[.)])(?:\s|$)))/;

function isTableRow(line: string) {
  return tablePipe.test(line) && !blockStart.test(line);
}

function tableCells(line: string) {
  const cells = line.trim().split(tablePipe);
  if (cells[0] === "") cells.shift();
  if (cells.at(-1) === "") cells.pop();
  return cells;
}

export function spaceMarkdownTables(text: string) {
  const lines = text.split(/\r\n?|\n/);
  const spaced: string[] = [];
  let fence: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const [, marker = "", info = ""] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (fence) {
      if (marker.startsWith(fence) && !info.trim()) fence = undefined;
    } else if (marker && (marker.startsWith("~") || !info.includes("`"))) {
      fence = marker;
    } else if (isTableRow(line)) {
      const separator = lines[i + 1] ?? "";
      const columns = tableCells(separator);
      if (!blockStart.test(separator) && columns.length === tableCells(line).length
        && columns.every(cell => /^:?-+:?$/.test(cell.trim()))) {
        // Feishu needs blank lines around tables. Preserve existing spacing and fenced code.
        if (spaced.at(-1)?.trim()) spaced.push("");
        spaced.push(line, separator);
        i++;
        while (isTableRow(lines[i + 1] ?? "")) {
          spaced.push(lines[++i]!);
        }
        if (lines[i + 1]?.trim()) spaced.push("");
        continue;
      }
    }
    spaced.push(line);
  }
  return spaced.join("\n");
}

export function sdkTransport(config: FeishuConfig, changed?: () => void): FeishuTransport & { connection(): ReturnType<WSClient["getConnectionStatus"]>["state"] } {
  const options = { ...config, domain: config.domain === "lark" ? Domain.Lark : Domain.Feishu, loggerLevel: LoggerLevel.warn };
  const client = new Client(options);
  const ws = new WSClient({ ...options, handshakeTimeoutMs: 15_000, onReady: changed, onError: changed,
    onReconnecting: changed, onReconnected: changed });
  async function send(chatId: string, type: "text" | "post" | "interactive" | "image" | "file", content: object, uuid?: string, recipientType: "chat_id" | "open_id" = "chat_id") {
    const data = { receive_id: chatId, msg_type: type, content: JSON.stringify(content), uuid };
    if ((type === "post" || type === "interactive") && Buffer.byteLength(JSON.stringify(data)) > postMaxBytes) {
      throw new Error("Feishu rich text or card request exceeds 30 KB");
    }
    const result = await client.im.message.create({ params: { receive_id_type: recipientType }, data });
    if (result.code || !result.data?.message_id) throw new Error(`Feishu message.create failed (${result.code})`);
    return result.data.message_id;
  }
  const sendText = (chatId: string, text: string) => send(chatId, "text", { text });
  return {
    connection: () => ws.getConnectionStatus().state,
    start: handlers => ws.start({ eventDispatcher: dispatcher(handlers) }),
    sendText,
    async sendMarkdown(chatId, text) {
      const post = { zh_cn: { content: [[{ tag: "md", text: spaceMarkdownTables(text) }]] } };
      try {
        return await send(chatId, "post", post);
      } catch {
        // The surface claims the notification before sending, so fall back in this attempt.
        return sendText(chatId, text);
      }
    },
    sendCard: (chatId, card, uuid) => send(chatId, "interactive", card, uuid),
    async updateCard(messageId, card) {
      const result = await client.im.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(card) } });
      if (result.code) throw new Error(`Feishu message.patch failed (${result.code})`);
    },
    async react(messageId, emoji) {
      const result = await client.im.messageReaction.create({ path: { message_id: messageId }, data: { reaction_type: { emoji_type: emoji } } });
      if (result.code) throw new Error(`Feishu messageReaction.create failed (${result.code})`);
    },
    async download(id, key, type) {
      if (!/^[a-zA-Z0-9_-]+$/.test(id) || !/^[a-zA-Z0-9_-]+$/.test(key)) throw new Error("Invalid Feishu attachment ID");
      const result = await client.im.messageResource.get({ path: { message_id: id, file_key: key }, params: { type } });
      return { stream: result.getReadableStream(), disposition: String(result.headers["content-disposition"] ?? ""),
        mime: result.headers["content-type"] };
    },
    async sendFile(recipient, name, type, bytes) {
      if (!/^(?:oc|ou)_[a-zA-Z0-9_-]+$/.test(recipient)) throw new Error("飞书收件人须为 chat_id 或 open_id。");
      const target = recipient.startsWith("ou_") ? "open_id" : "chat_id";
      if (type.startsWith("image/") && bytes.length <= 10 * 1024 * 1024) {
        const image = await client.im.image.create({ data: { image_type: "message", image: bytes } });
        if (!image?.image_key) throw new Error("飞书图片上传失败。");
        return send(recipient, "image", { image_key: image.image_key }, undefined, target);
      } else {
        const file = await client.im.file.create({ data: { file_type: "stream", file_name: name, file: bytes } });
        if (!file?.file_key) throw new Error("飞书文件上传失败。");
        return send(recipient, "file", { file_key: file.file_key }, undefined, target);
      }
    },
    async close() { ws.close({ force: true }); },
  };
}
