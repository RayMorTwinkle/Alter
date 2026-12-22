import { conversationDoc } from "./runtime.ts";

export const PublicOrigin = conversationDoc<{ origin?: string }>("public-origin", () => ({}));

export { alterOriginFromRedirect } from "@alter/plugin-sdk";
