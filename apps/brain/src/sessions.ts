import { randomUUID } from "node:crypto";
import {
  context, historicalTaskHeadlines, readLedger, nativeSessionForTask, nativeSessionKey, nativeSessionManagement, NodeSessionsError,
  readTaskHistory, readTranscript, Requests, SessionManagement, setNativeSessionManaged, taskSessionStatus, taskSource, taskStage, validHarness,
  type AlterApp, type TaskMessageTarget, type TaskSource, type TaskStage,
} from "@alter/core";
import type { HarnessId } from "@alter/node-protocol";
import { HttpError } from "@alter/core/static";

type SessionSummary = {
  key: string; node: string | null; harness: HarnessId | "brain"; sessionId?: string;
  title: string; cwd?: string; inRoots: boolean; managed: boolean; updatedAt: number; taskId?: string; stage?: TaskStage; pending?: number;
  headline?: string; source?: TaskSource; pluginId?: string;
};
type SessionGroup = { harness: SessionSummary["harness"]; available: boolean; error?: string; sessions: SessionSummary[] };
type SessionsOverview = { computers: { node: string | null; name: string; online: boolean; harnesses: SessionGroup[] }[] };
type Listing = { sessions: Awaited<ReturnType<AlterApp["nodes"]["sessions"]>>; error?: string };

function sessionTarget(key: string): TaskMessageTarget {
  const task = /^task:([\w-]+)$/.exec(key);
  if (task) return { taskId: task[1]! };
  const native = /^native:([\w-]+):([\w-]+):([\w-]+)$/.exec(key);
  if (native) {
    const [, node, harness, encoded] = native;
    const sessionId = Buffer.from(encoded!, "base64url").toString();
    if (validHarness.check(harness) && sessionId.length <= 256 && !/[\x00-\x1f]/.test(sessionId) &&
        sessionId && Buffer.from(sessionId).toString("base64url") === encoded) {
      return { node: node!, harness, sessionId };
    }
  }
  throw new HttpError(404, "Unknown session");
}

const ranks: Partial<Record<TaskStage, number>> = { "needs-you": 0, running: 1, queued: 2 };
const rank = (s: SessionSummary) => s.stage ? ranks[s.stage] ?? 3 : 3;

export function createSessionsApi(app: AlterApp) {
  const ttl = 60_000;
  const cache = new Map<string, { roots: string; expires: number; result?: Listing; running?: Promise<Listing> }>();
  function list(node: string, harness: HarnessId, roots: string[], refresh: boolean): Promise<Listing> {
    const key = node + ":" + harness, fingerprint = JSON.stringify(roots);
    let entry = cache.get(key);
    if (entry?.roots !== fingerprint) {
      entry = { roots: fingerprint, expires: 0 };
      cache.set(key, entry);
    }
    if (entry.running) return entry.running;
    if (!refresh && entry.result && entry.expires > app.now()) return Promise.resolve(entry.result);
    const current = entry;
    current.running = app.nodes.sessions(node, harness, undefined, 30)
      .then(sessions => ({ sessions: sessions.slice(0, 30) }), error => ({ sessions: [], error: error instanceof Error ? error.message : String(error) }))
      .then(result => {
        current.result = result;
        current.expires = app.now() + ttl;
        delete current.running;
        return result;
      });
    return current.running;
  }

  async function overview(refresh: boolean): Promise<SessionsOverview> {
    const nodes = await app.nodes.all();
    const eligible = new Set(nodes.flatMap(node => node.online
      ? node.harnesses.filter(h => h.state !== "missing" && h.sessions).map(h => node.id + ":" + h.id) : []));
    for (const key of cache.keys()) if (!eligible.has(key)) cache.delete(key);

    const computers: SessionsOverview["computers"] = await Promise.all(nodes.map(async node => ({
      node: node.id, name: node.name, online: node.online,
      harnesses: await Promise.all(node.harnesses.map(async (h): Promise<SessionGroup> => {
        const canList = h.state !== "missing" && !!h.sessions;
        const listing = node.online && canList ? await list(node.id, h.id, node.roots, refresh) : undefined;
        const sessions = (listing?.sessions ?? []).map(({ sessionId, title, cwd, inRoots, updatedAt }) => ({
          key: nativeSessionKey({ node: node.id, harness: h.id, sessionId }), node: node.id, harness: h.id, sessionId,
          title: title || sessionId, cwd, inRoots, managed: false, updatedAt: updatedAt ?? 0,
        }));
        return { harness: h.id, available: h.available || canList, ...(listing?.error !== undefined && { error: listing.error }), sessions };
      })),
    })));
    computers.push({ node: null, name: "Brain", online: true, harnesses: [{ harness: "brain", available: true, sessions: [] }] });
    return app.main.commit(async tx => {
      const tasks = await readTaskHistory(tx, app.main.id);
      const { overrides } = await tx.doc(SessionManagement, app.main.id);
      const managed = nativeSessionManagement(overrides, tasks);
      const historical = Object.values(tasks).some(task => task.status === "completed" && !task.headline)
        ? historicalTaskHeadlines(tasks, (await readLedger(tx, app.main.id)).entries) : undefined;
      const requests = (await tx.doc(Requests, app.main.id)).pending;
      const pending = new Map<string, number>();
      for (const req of Object.values(requests)) {
        if (req.taskId && req.audience === "user" && !req.checking) pending.set(req.taskId, (pending.get(req.taskId) ?? 0) + 1);
      }
      const byNode = new Map(computers.map(computer => [computer.node, computer]));
      const byKey = new Map<string, SessionSummary>();
      for (const computer of computers) for (const group of computer.harnesses) {
        for (const session of group.sessions) {
          if (session.node && session.harness !== "brain" && session.sessionId) {
            session.managed = managed({ node: session.node, harness: session.harness, sessionId: session.sessionId });
          }
          byKey.set(session.key, session);
        }
      }
      const seen = new Set<string>();
      const nativeConversations = new Set(Object.values(tasks).filter(nativeSessionForTask).map(task => task.conversationId));
      for (const [taskId, task] of Object.entries(tasks).reverse().sort((a, b) => b[1].createdAt - a[1].createdAt)) {
        const native = nativeSessionForTask(task);
        const key = native ? nativeSessionKey(native) : "task:" + taskId;
        const identity = native ? key : "conversation:" + task.conversationId;
        if (seen.has(identity) || !native && nativeConversations.has(task.conversationId)) continue;
        seen.add(identity);
        const node = task.runner?.node ?? null, harness = task.runner?.harness ?? "brain";
        const count = pending.get(taskId) ?? 0;
        const stage = taskStage(task, count);
        const updatedAt = Math.max(task.createdAt, task.endedAt ?? 0, task.messages?.at(-1)?.at ?? 0);
        const headline = task.headline ?? historical?.get(taskId);
        const metadata = { taskId, ...(task.pluginId && { pluginId: task.pluginId }), stage, pending: count, source: taskSource(task), ...(headline && { headline }) };
        const row = byKey.get(key);
        if (native && !managed(native)) {
          if (row) {
            row.updatedAt = Math.max(row.updatedAt, updatedAt);
            if (stage === "queued" || stage === "running" || stage === "needs-you") Object.assign(row, { stage, pending: count });
          }
          continue;
        }
        if (row) {
          Object.assign(row, metadata, { updatedAt: Math.max(row.updatedAt, updatedAt) });
          if (headline) row.title = headline;
          else if (row.title === row.sessionId) row.title = task.brief.trim() || row.title;
          continue;
        }
        const computer = byNode.get(node);
        if (!computer) continue;
        let group = computer.harnesses.find(h => h.harness === harness);
        if (!group) {
          group = { harness, available: false, sessions: [] };
          computer.harnesses.push(group);
        }
        group.sessions.push({ key, node, harness, ...(native && { sessionId: native.sessionId }), title: headline || task.brief.trim() || taskId,
          ...(task.cwd && { cwd: task.cwd }), inRoots: true, managed: true, updatedAt, ...metadata });
      }
      for (const computer of computers) for (const group of computer.harnesses) {
        group.sessions.sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
      }
      return { computers };
    }, context);
  }

  async function transcript(key: string, since: number | undefined) {
    const target = sessionTarget(key);
    const { native, conversationId, taskId, running } = await taskSessionStatus(app.main, target);
    if (native) {
      const { items } = await app.nodes.readSession(native.node, native.harness, native.sessionId, { since });
      return { items: since === undefined ? items : items.filter(item => item.at > since), running, taskId };
    }
    if (conversationId === undefined) throw new HttpError(404, "Unknown session");
    const conversation = await app.harness.conversation(conversationId, context);
    if (!conversation) throw new HttpError(404, "Unknown conversation");
    const items = await readTranscript(conversation);
    return { items: since === undefined ? items : items.filter(item => item.at > since), running, taskId };
  }

  async function message(target: TaskMessageTarget, text: string) {
    const result = await app.replyToTask("taskId" in target ? target.taskId : target, text, `http-${randomUUID()}`, undefined, { fresh: true });
    if ("error" in result) throw new HttpError(result.status ?? 409, result.error);
    return result.taskId;
  }

  async function setManaged(key: string, managed: boolean) {
    const { native, taskId } = await taskSessionStatus(app.main, sessionTarget(key));
    if (!native) {
      if (!managed) throw new HttpError(409, "此任务由 Alter 执行，无法取消接管");
      return { managed };
    }
    const { node, harness, sessionId } = native;
    const listed = cache.get(node + ":" + harness)?.result?.sessions.find(session => session.sessionId === sessionId);
    async function read(limit: number) {
      try {
        const result = await app.nodes.readSession(node, harness, sessionId, { limit });
        if (!result.cwd) throw new HttpError(502, "节点未返回会话工作目录");
        return { ...result, cwd: result.cwd };
      } catch (error) {
        if (error instanceof NodeSessionsError && error.status === 503) throw new HttpError(409, "电脑不在线，无法确认会话");
        throw error;
      }
    }
    if (!managed) {
      if (!taskId && !listed) {
        const management = await app.harness.snapshot(SessionManagement, app.main.id, context);
        if (!management || !Object.hasOwn(management.overrides, nativeSessionKey(native))) await read(0);
      }
      await setNativeSessionManaged(app.main, native, { managed });
      return { managed };
    }
    const computer = (await app.nodes.all()).find(entry => entry.id === node);
    if (!computer) throw new HttpError(404, "找不到这台电脑");
    if (!computer.online) throw new HttpError(409, "电脑不在线，无法接管会话");
    const { cwd, inRoots, items } = await read(20);
    if (!inRoots) throw new HttpError(409, computer.cloud ? "云端节点的允许目录固定为 /work" :
      "请先在这台电脑本机添加会话工作目录，再接管会话。");
    const recent = items.flatMap(item => item.kind === "user" || item.kind === "assistant"
      ? [{ kind: item.kind, text: item.text.slice(0, 500) }] : []).slice(-8);
    const title = (listed?.title?.trim() || recent.find(item => item.kind === "user")?.text.trim() || sessionId).slice(0, 200);
    await setNativeSessionManaged(app.main, native, { managed, at: app.now(), title, nodeName: computer.name, cwd, recent });
    return { managed };
  }

  return { overview, transcript, message: (key: string, text: string) => message(sessionTarget(key), text),
    taskMessage: (taskId: string, text: string) => message({ taskId }, text), setManaged };
}
