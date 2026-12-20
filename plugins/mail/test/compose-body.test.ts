import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simpleParser } from "mailparser";
import { afterEach, expect, it } from "vitest";
import { openAttachments } from "../../../packages/core/src/attachments.ts";
import { setup } from "./fake.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==", "base64");
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "alter-mail-body-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "workspace");
  const attachments = openAttachments({ root: () => root, dataDir: dir, timeZone: "UTC", now: Date.now });
  async function save(name: string, data: Buffer) {
    return attachments.receive({ source: "web", name,
      bytes: (async function* () { yield data; })() });
  }
  const image = await save("报 表.png", png);
  const page = await save("interactive.html", Buffer.from("<script>interactive()</script>"));
  const f = setup();
  cleanup.push(await f.plugin.start!({ attachments, emit: async () => {} }));
  return { ...f, image, page, dir, root };
}

const to = "reader@example.test";
const parsed = (raw: Buffer) => simpleParser(raw, { skipImageLinks: true });

it("sends Markdown as multipart/alternative with inline CSS, related images and ordinary attachments", async () => {
  const f = await fixture();
  const markdown = `# 报告\n\n**完成**\n\n![截图](<${f.image.path}>)\n\n![同图](<${f.image.path}>)`;
  await f.call("mail_send", { to, subject: "Markdown", text: markdown, attachments: [f.page.path] });
  const [, , raw] = f.clients.smtp.mock.calls[0]!;
  const message = await parsed(raw);
  expect(raw.toString()).toMatch(/Content-Type: multipart\/alternative/i);
  expect(raw.toString()).toMatch(/Content-Type: multipart\/related/i);
  expect(message.text).toContain("完成");
  expect(message.text).not.toContain("**完成**");
  expect(message.html).toContain("<strong>完成</strong>");
  expect(message.html).toMatch(/<body style="[^"]*color:/);
  expect(message.html).not.toContain("<style");
  const [inline, attached] = message.attachments;
  expect(inline!.content).toEqual(png);
  expect(message.html).toContain(`cid:${inline!.cid}`);
  expect((String(message.html).match(/cid:/g) ?? []).length).toBe(2);
  expect(attached).toMatchObject({ filename: "interactive.html", content: Buffer.from("<script>interactive()</script>") });
});

it("cleans a complete HTML draft and inlines its styles without loading linked CSS or images", async () => {
  const f = await fixture();
  const html = `<!doctype html><html><head><link rel="stylesheet" href="file:///outside.css"><style>
    .title { color: teal; background-image: url('/outside.png'); padding: 4px }
  </style></head><body><h1 class="title" onclick="evil()">正文</h1>
  <script>evil()</script><iframe src="https://example.test/"></iframe><a href="javascript:evil()">链接</a>
  <img alt="本地" src="${encodeURI(f.image.path)}"><img src="https://example.test/remote.png">
  </body></html>`;
  expect((await f.call("mail_draft", { to, subject: "整页", html, text: "ignored" })).text).toBe("Draft saved");
  const drafts = f.sessions.find(session => session.append.mock.calls.length)!;
  const [mailbox, raw, flags] = drafts.append.mock.calls[0]!;
  expect([mailbox, flags]).toEqual(["custom/drafts", ["\\Draft"]]);
  const message = await parsed(raw);
  expect(message.text).toContain("正文");
  expect(message.text).not.toContain("ignored");
  expect(message.html).toMatch(/<h1 style="[^"]*color:\s*teal/);
  expect(message.html).toContain("https://example.test/remote.png");
  expect(message.html).toContain("cid:" + message.attachments[0]!.cid);
  expect(message.html).not.toMatch(/<script|evil\(|<iframe|<link|<style|background-image|outside\.png/i);
  expect(f.clients.smtp).not.toHaveBeenCalled();
});

it("formats replies and forwards, preserving original forward attachments and treating quoted text literally", async () => {
  const f = await fixture();
  const quoted = '原文 <img src="/must-not-read.png"> & <!DOCTYPE html>';
  f.inbox.set(7, { uid: 7, seq: 7, envelope: { from: [{ address: to }], subject: "Thread", messageId: "<thread@example.test>" },
    bodyStructure: { type: "multipart/mixed", childNodes: [{ type: "text/plain", part: "1" },
      { type: "application/octet-stream", part: "2", disposition: "attachment", dispositionParameters: { filename: "original.bin" } }] } });
  f.parts.set("1", Buffer.from(quoted));
  f.parts.set("2", Buffer.from("original"));
  await f.call("mail_reply", { uid: 7, html: "<p><strong>回复</strong></p>", attachments: [f.page.path] });
  const reply = await parsed(f.clients.smtp.mock.calls[0]![2]);
  expect(reply.inReplyTo).toBe("<thread@example.test>");
  expect(reply.html).toContain("<strong>回复</strong>");
  expect(reply.attachments.map(a => a.filename)).toEqual(["interactive.html"]);

  f.api.taskId++;
  await f.call("mail_forward", { uid: 7, to: [to], text: "**导语**", attachments: [f.page.path] });
  const forward = await parsed(f.clients.smtp.mock.calls[1]![2]);
  expect(forward.text).toContain(quoted);
  expect(forward.html).toContain("<strong>导语</strong>");
  expect(forward.html).toContain('&lt;img src="/must-not-read.png"&gt;');
  expect(forward.attachments.map(a => a.filename)).toEqual(["original.bin", "interactive.html"]);
});

it("blocks paths outside the workspace and files Sent only when the MIME bytes match SMTP", async () => {
  const f = await fixture();
  const other = join(f.dir, "private-test.txt");
  const link = join(f.root, "link.txt");
  await writeFile(other, "private");
  await symlink(other, link);
  const args = { to, subject: "stable", text: "body", attachments: [f.page.path] };
  await expect(f.call("mail_send", { ...args, attachments: [link] })).rejects.toThrow("工作区");
  expect(f.clients.smtp).not.toHaveBeenCalled();

  const open = f.clients.imap.getMockImplementation()!;
  f.clients.imap.mockImplementationOnce(() => {
    const client = open();
    client.append.mockRejectedValueOnce(new Error("IMAP disconnected"));
    return client;
  });
  await expect(f.call("mail_send", args)).rejects.toThrow("filing is unconfirmed");
  const original = await parsed(f.clients.smtp.mock.calls[0]![2]);
  await writeFile(f.page.path, "edited");
  await expect(f.call("mail_send", args)).rejects.toThrow("MIME content changed");
  await writeFile(f.page.path, original.attachments[0]!.content);
  const { text: id } = await f.call("mail_send", args);
  expect(f.sent.get(id)).toEqual(f.clients.smtp.mock.calls[0]![2]);
  expect(f.clients.smtp).toHaveBeenCalledTimes(1);
});

it("preserves plain text when resuming Sent filing for a send accepted before the upgrade", async () => {
  const f = await fixture();
  const id = "<legacy.accepted@example.test>";
  Object.assign(f.docs.receipts, { "12": { address: "me@example.test", to, messageId: id, created: 123, phase: "accepted" } });
  const text = "Previous **plain** body";
  expect((await f.call("mail_send", { to, subject: "migration", text })).text).toBe(id);
  const message = await parsed(f.sent.get(id)!);
  expect(message.html).toBe(false);
  expect(message.text?.trim()).toBe(text);
  expect(f.clients.smtp).not.toHaveBeenCalled();
});
