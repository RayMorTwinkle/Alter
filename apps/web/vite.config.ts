import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const api = process.env.ALTER_API ?? "http://127.0.0.1:4317";

export default defineConfig({
  plugins: [react()],
  envDir: process.env.ALTER_RUNTIME === "development" ? false : undefined,
  // Point ALTER_API at the gateway (http://127.0.0.1:4300) to develop against accounts and pairing too.
  server: { port: 5173, proxy: { "/api": { target: api, changeOrigin: false }, "/gateway": { target: api, changeOrigin: false } } },
  // Older Android WebViews (Chrome 101 on the T508N) drop `@media (width<=900px)` range syntax, so keep the classic form.
  build: { outDir: "dist", emptyOutDir: true, target: ["chrome100", "safari15", "firefox115"], cssTarget: ["chrome100", "safari15"] },
});
