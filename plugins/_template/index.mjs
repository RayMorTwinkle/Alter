import { definePlugin } from "@alter/plugin-sdk";

export default definePlugin(() => ({
  tools: {
    async echo({ text }, ctx) {
      await ctx.log("echo");
      return { text };
    },
  },
}));
