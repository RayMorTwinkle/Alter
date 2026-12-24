import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { imageType, type AttachmentStore } from "@alter/plugin-sdk";
import juice from "juice";
import { marked } from "marked";
import { simpleParser } from "mailparser";
import sanitize from "sanitize-html";
import type { Message, MessageAttachment } from "./client.ts";

export type BodyArgs = { text?: string; html?: string; attachments?: string[] };

const markdownStyles = `
body { color: #1f2937; font: 16px/1.6 Arial, sans-serif; }
pre { background-color: #f3f4f6; padding: 12px; white-space: pre-wrap; }
code { font-family: monospace; background-color: #f3f4f6; }
blockquote { border-left: 3px solid #d1d5db; padding-left: 12px; margin-left: 0; }
table { border-collapse: collapse; }
td, th { border: 1px solid #d1d5db; padding: 6px 10px; text-align: left; }
img { max-width: 100%; height: auto; }
`;

const tags = [...sanitize.defaults.allowedTags, "html", "head", "title", "body", "img", "hr"];
const attributes = {
  "*": ["style", "dir", "lang", "align", "valign", "bgcolor", "width", "height"],
  a: ["href", "title"],
  img: ["src", "alt", "title"],
  table: ["border", "cellpadding", "cellspacing"],
  td: ["colspan", "rowspan"],
  th: ["colspan", "rowspan", "scope"],
  ol: ["start", "type"],
};
const discard = ["script", "style", "textarea", "option", "noscript", "iframe", "object", "svg", "math", "template"];
const staticStyle = /^(?!.*(?:\b(?:url|expression|image|image-set|cross-fade|element|attr|var)\s*\(|[\\<>\p{C}])).+$/iu;
const properties = ("background background-color border border-top border-right border-bottom border-left border-width " +
  "border-style border-color border-radius border-collapse border-spacing box-shadow color display font font-family font-size " +
  "font-weight font-style letter-spacing line-height list-style list-style-type margin margin-top margin-right margin-bottom " +
  "margin-left max-width min-width max-height min-height height width padding padding-top padding-right padding-bottom " +
  "padding-left text-align text-decoration text-indent text-transform table-layout vertical-align white-space word-break").split(" ");
const styleRules = { "*": Object.fromEntries(properties.map(property => [property, [staticStyle]])) };

function escapeHtml(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function localImage(src: string) {
  const path = src.trim();
  if (/^file:/i.test(path)) return fileURLToPath(path);
  if (!path || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(path)) return;
  try { return decodeURIComponent(path); }
  catch { return path; }
}

function insertQuote(html: string, quote: string) {
  const block = `<pre style="white-space: pre-wrap; font-family: monospace;">${escapeHtml(quote)}</pre>`;
  return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, () => block + "</body>") : html + block;
}

export async function composeBody(args: BodyArgs, store?: Pick<AttachmentStore, "read">, original?: {
  text: string; attachments?: MessageAttachment[];
}): Promise<Pick<Message, "text" | "html" | "attachments">> {
  const markdown = args.html === undefined;
  const html = markdown ? `<html><head><style>${markdownStyles}</style></head><body>${marked.parse(args.text ?? "", { async: false })}</body></html>` : args.html!;
  const images = new Map<string, string>();
  const prepare = sanitize(html, {
    allowedTags: [...tags, "style"], allowVulnerableTags: true,
    allowedAttributes: { ...attributes, "*": [...attributes["*"], "class", "id"] },
    nonTextTags: discard, allowedSchemes: ["http", "https", "mailto", "file", "cid"], allowProtocolRelative: false,
    transformTags: { img: (tagName, attribs) => {
      const path = attribs.src && localImage(attribs.src);
      if (path) {
        const cid = "alter." + createHash("sha256").update(path).digest("hex") + "@inline";
        images.set(path, cid);
        attribs.src = "cid:" + cid;
      }
      return { tagName, attribs };
    } },
  });
  // juice(html) inlines embedded styles without fetching network or filesystem resources.
  const inlined = juice(prepare, { preserveMediaQueries: false, preserveFontFaces: false, preserveKeyFrames: false, preservePseudos: false });
  const clean = sanitize(inlined, {
    allowedTags: tags, allowedAttributes: attributes, allowedStyles: styleRules,
    nonTextTags: discard, allowedSchemes: ["http", "https", "mailto", "cid"], allowProtocolRelative: false,
  });
  const mime = "Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n" + clean;
  const fallback = (await simpleParser(Buffer.from(mime), { skipTextToHtml: true, skipImageLinks: true })).text ?? "";
  const attachments = [...original?.attachments ?? []];

  async function load(path: string, cid?: string) {
    if (!store) throw new Error("本地邮件附件需要已配置的工作区。");
    const file = await store.read(path);
    const contentType = cid ? imageType(file.content) : file.type;
    if (!contentType) throw new Error("内嵌图片仅支持 PNG、JPEG、GIF、WebP：" + file.name);
    attachments.push({ filename: file.name, contentType, content: file.content, ...(cid && { cid }) });
  }

  for (const [path, cid] of images) if (clean.includes("cid:" + cid)) await load(path, cid);
  for (const path of args.attachments ?? []) await load(path);
  return {
    text: [fallback, original?.text].filter(Boolean).join("\n\n") || " ",
    html: (original ? insertQuote(clean, original.text) : clean) || " ",
    attachments,
  };
}
