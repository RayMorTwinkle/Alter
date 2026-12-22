import { definePlugin } from "@alter/plugin-sdk";

export default definePlugin(() => ({
  tools: {
    async echo({ text }, ctx) {
      // Use the invocation signal for cancellable work. Keep request contents out of logs.
      ctx.signal.throwIfAborted();
      await ctx.log("echo");
      return { text };
    },
  },
}));
