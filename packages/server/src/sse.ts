import type { ServerResponse } from "node:http";
import type { NativeNotification } from "@alter/node-protocol";
import {
  observeSurface, readSurfaceHistory, subscribeHeartbeat,
  type AlterApp, type Notification, type PluginSseFeed, type PluginWebExtensions,
} from "@alter/core";
import { historyWindow, webSnapshot } from "./history.ts";
import type { WebPluginManager } from "./plugins.ts";

export function formatSseFrame(event: string, data: unknown) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function createEventHub(
  app: AlterApp,
  options: {
    plugins?: WebPluginManager;
    extensions: () => PluginWebExtensions[];
    sourceList: () => Promise<unknown[]>;
  },
) {
  const { plugins, extensions, sourceList } = options;
  let ringExpiry: NodeJS.Timeout | undefined;
  const nativeClients = new Map<ServerResponse, { token: string; event: "native" | "phone" }>();
  let notices: NativeNotification[] = [];
  const clients = new Map<ServerResponse, string>();
  // Bytes still queued from a client's initial burst; the stall limit counts only what piles up after it.
  const backlog = new WeakMap<ServerResponse, number>();

  function write(res: ServerResponse, frame: string) {
    // A disconnected or stalled client can rebuild from a snapshot on reconnect.
    if (res.destroyed || res.writableLength > (backlog.get(res) ?? 0) + 1024 * 1024) {
      clients.delete(res);
      nativeClients.delete(res);
      res.destroy();
      return;
    }
    res.write(frame);
  }

  function broadcast(event: string, data: unknown) {
    const message = formatSseFrame(event, data);
    for (const res of clients.keys()) write(res, message);
  }

  let displayed = new Set<string>();
  let deliveries = Promise.resolve();
  function webDelivery(items: Notification[]) {
    const unread = items.filter(item => item.kind !== "event" && item.level === "now" && item.status === "unread" && item.pushedAt === undefined);
    const fresh = unread.filter(item => !displayed.has(item.id));
    displayed = new Set(unread.map(item => item.id));
    if (fresh.length) deliveries = app.notifications.delivered(fresh.reverse()).catch(error => {
      for (const item of fresh) displayed.delete(item.id);
      console.warn("Web notification receipt failed", error);
    });
  }

  let latestFeedback: Awaited<ReturnType<AlterApp["feedback"]["view"]>>;
  const surface = await observeSurface(app, ({ event, data }) => {
    if (event === "feedback") latestFeedback = data;
    if (event === "notifications") {
      notices = app.nodes.publishNotifications(data);
      clearTimeout(ringExpiry);
      const next = Math.min(...data.flatMap(n => n.ongoing && n.expiresAt !== undefined ? [n.expiresAt] : []));
      if (Number.isFinite(next)) ringExpiry = setTimeout(() => {
        void app.nodes.expireOngoingNotifications().catch(() => console.warn("Could not expire ongoing notifications"));
      }, Math.max(1, next - app.now())).unref();
      const nativeFrame = formatSseFrame("native", notices);
      const phoneFrame = formatSseFrame("phone", notices);
      for (const [client, meta] of nativeClients) write(client, meta.event === "native" ? nativeFrame : phoneFrame);
    }
    if (!clients.size) return;
    const payload = event === "tasks" || event === "ledger" || event === "notifications" ? historyWindow(event, data) : data;
    broadcast(event, payload);
    if (event === "notifications" && clients.size) webDelivery(data);
  }, { timelineHistory: true });

  const publishSources = () => {
    if (clients.size) void sourceList().then(sources => broadcast("sources", sources)).catch(() => {});
  };
  const stopNodeSources = app.nodes.subscribeSources(publishSources);
  const stopBrainSources = plugins?.sources?.subscribe(publishSources);

  const feeds = new Map<string, { feed: PluginSseFeed; stop(): void }>();
  function bindFeeds() {
    const next = new Map<string, PluginSseFeed>();
    for (const web of extensions()) for (const feed of web.sse ?? []) {
      if (feed.event !== "sources" && !next.has(feed.event)) next.set(feed.event, feed);
    }
    for (const [event, binding] of feeds) {
      if (next.get(event) === binding.feed) continue;
      binding.stop();
      feeds.delete(event);
      if (!next.has(event) && clients.size) broadcast(event, binding.feed.cleared ?? null);
    }
    for (const [event, feed] of next) {
      if (feeds.has(event)) continue;
      const publish = () => { if (clients.size && feeds.get(event)?.feed === feed) broadcast(event, feed.snapshot()); };
      feeds.set(event, { feed, stop: feed.subscribe(publish) });
      publish();
    }
  }
  bindFeeds();

  const publishNodes = () => {
    if (clients.size) void app.nodes.all().then(nodes => broadcast("nodes", nodes)).catch(() => {});
  };
  const stopNodeUpdates = app.nodes.plugins.subscribe(publishNodes);
  const stopNodeBrowser = app.nodes.subscribeBrowser(publishNodes);
  const stopNodeSettings = app.nodes.subscribeSettings(publishNodes);
  const stopPlugins = plugins?.subscribe(() => {
    bindFeeds();
    if (clients.size) broadcast("plugins", plugins.list());
  });
  const ext = plugins?.ext;
  const stopExt = ext?.subscribe(() => {
    if (clients.size) { broadcast("ext-plugins", ext.list()); broadcast("plugins", plugins!.list()); }
  });
  const stopHeartbeat = await subscribeHeartbeat(app.harness, event => broadcast("heartbeat", event));
  const ping = setInterval(() => {
    for (const res of nativeClients.keys()) write(res, ": ping\n\n");
    for (const res of clients.keys()) write(res, ": ping\n\n");
  }, 20_000).unref();

  return {
    surface,
    disconnectSession(token: string) {
      for (const [client, meta] of nativeClients) if (meta.token === token) client.end();
      for (const [client, owner] of clients) if (owner === token) { clients.delete(client); client.end(); }
    },
    attachNative(res: ServerResponse, token: string, event: "native" | "phone" = "native") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" });
      nativeClients.set(res, { token, event });
      res.on("close", () => nativeClients.delete(res));
      write(res, formatSseFrame(event, notices));
    },
    async attachWeb(res: ServerResponse, token: string) {
      const sources = await sourceList();
      const snapshot = await readSurfaceHistory(app, surface.snapshot());
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
      clients.set(res, token);
      const stopMemory = app.memory.subscribe(() => {
        if (clients.has(res)) write(res, formatSseFrame("memory", app.memory.store.view()));
      });
      res.on("close", () => { clients.delete(res); stopMemory(); });
      backlog.set(res, Infinity);
      write(res, formatSseFrame("snapshot", webSnapshot(snapshot, surface.fullTimeline())));
      if (clients.has(res)) webDelivery(snapshot.notifications);
      if (surface.partial) write(res, formatSseFrame("delta", surface.partial));
      if (plugins) write(res, formatSseFrame("plugins", plugins.list()));
      if (ext) write(res, formatSseFrame("ext-plugins", ext.list()));
      for (const { feed } of feeds.values()) if (feed.onConnect !== false) write(res, formatSseFrame(feed.event, feed.snapshot()));
      write(res, formatSseFrame("sources", sources));
      write(res, formatSseFrame("feedback", latestFeedback));
      backlog.set(res, res.writableLength);
    },
    dispose() {
      clearInterval(ping);
      stopHeartbeat();
      stopPlugins?.();
      stopNodeUpdates();
      stopNodeBrowser();
      stopNodeSettings();
      stopNodeSources();
      stopBrainSources?.();
      stopExt?.();
      for (const binding of feeds.values()) binding.stop();
      feeds.clear();
      surface.detach();
      for (const res of clients.keys()) res.end();
      clients.clear();
      for (const res of nativeClients.keys()) res.end();
      nativeClients.clear();
      clearTimeout(ringExpiry);
    },
    flushDeliveries: () => deliveries,
  };
}
