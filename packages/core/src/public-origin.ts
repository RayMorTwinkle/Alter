import { conversationDoc } from "./runtime.ts";

export const PublicOrigin = conversationDoc<{ origin?: string }>("public-origin", () => ({}));

export function alterOriginFromRedirect(redirectUri: string | undefined) {
  if (!redirectUri) return;
  const url = URL.parse(redirectUri);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
  if (/^(?:localhost\.?|.*\.localhost\.?|127\.|0\.0\.0\.0$|\[::(?:1)?\]$)/.test(url.hostname)) return;
  return url.origin;
}
