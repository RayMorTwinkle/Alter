import { contentText } from "@earendil-works/pi-ai";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { attachmentPrompt, openAttachments, type Attachment } from "./attachments.ts";
import { attachmentTools } from "./attachment-tools.ts";
import { startSurface, type AlterSurface } from "./observe.ts";
import { registerUserChannel, type UserChannel } from "./user-channels.ts";
import { NodeHub, nodeSessionsTool, nodeStatusTool } from "./nodes.ts";
import { createFeedback } from "./feedback-service.ts";
import { FeedbackError } from "./feedback.ts";
import { feedbackCall } from "./feedback-model.ts";
import { feedbackPaused, Preferences } from "./feedback-settings.ts";
import { borrowForSource, SourceBorrow } from "./source-borrow.ts";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import { clampThinkingLevel } from "@earendil-works/pi-ai/models";
import { approvalClocks, builtinToolAction, createBroker, recoverRequests } from "./broker.ts";
import { activeLease, LeaseHistory, Leases, leaseTarget, leaseWindow } from "./leases.ts";
import { judge } from "./approval-model.ts";
import { createBrainShell } from "./brain-shell.ts";
import type { CommandDeclaration } from "./commands.ts";
import { createLifecycle } from "./lifecycle.ts";
import { createMainPrompt } from "./main-prompt.ts";
import { compactionSettings, mainCompaction } from "./compaction.ts";
import { blockedMainTool, createMainInterruption, interruptibleMainTool, interruptingMain, mainInterruptions, waitForMainAbort } from "./main-interruption.ts";
import { repeatedToolFailure } from "./main-tool-context.ts";
import { openSettings } from "./settings.ts";
import { createCapabilityRegistry, createDemoCapabilities, type AlterPlugin, type PluginHost } from "./capabilities.ts";
import type { CapabilityTool, NativePluginDescription } from "./plugin-settings.ts";
import {
  AgentDoc, configure, context, conversationDoc, createRegistry, defineExtension, defineTask, defineTool,
  GenerationTask, Harness, hook, hookTask, LiveDoc, ProviderDoc, reply, storageDirectories, ToolTask, type Conversation,
  type ConversationId, type EntryId, type HarnessOptions, type ModelRef, type ModelThinkingLevel, type Storage, type JsonObject, type ToolRegistration, type TaskId, type Tx,
} from "./runtime.ts";
import { defaultApprovalTimeoutMs, proactiveConfig, validateApprovalTimeout } from "./config.ts";
import { observeDeployResult } from "./deploy-report.ts";
import { defaultTimeZone, inputClock } from "./clock.ts";
import { calendarTime } from "./calendar-time.ts";
import { emitEvent, startEventBus } from "./events.ts";
import { observeHeartbeatRuns } from "./heartbeat-runs.ts";
import { digestSummary } from "./digest-summary.ts";
import { registerReports } from "./reports.ts";
import { registerHeartbeat } from "./heartbeat.ts";
import { Heartbeat, restoreActivity } from "./heartbeat-state.ts";
import { pluginNotifications, addNotification, claim, isClaimed, digestSource, staySilentTool, deliverReply, notificationClocks, recordDeliveries, WakeNotifications, wakeNotifications, type Notification } from "./notifications.ts";
import { createProactiveBudget, maintainUsage } from "./usage.ts";
import { startRetention } from "./history.ts";
import { openDebugTraces, type DebugTraces } from "./debug-traces.ts";
import { gatewayCapabilities, gatewayPools, auxiliaryModels, tagRequest, withUsage } from "./models.ts";
import { createTriage } from "./triage.ts";
import { consolidationThreshold, startConsolidation } from "./memory-consolidation.ts";
import { createMemory } from "./memory.ts";
import { createScheduledTasks } from "./scheduled-tasks.ts";
import { createScheduler } from "./scheduler.ts";
import { readSkillTool, skillsDirectory } from "./skills.ts";
import { openSkills } from "./skill-store.ts";
import { consumeReports, hasUserInput, mainInputContext, queuedReports, submitWake } from "./timeline.ts";
import { activeWake, observeWakes } from "./wake.ts";
import { TaskIdentity, Tasks } from "./state.ts";
import { createWatches, WatchTools, watchInstructions } from "./watch.ts";
import { BackgroundTask, createTaskCancellation, createDispatcher, createTaskReplies, dispatchTool, taskMessage, taskStatus, workerInstructions, TaskTools } from "./tasks.ts";
import { withStrictToolArguments } from "./tool-validation.ts";

export { Events } from "./events.ts";
export { Leases, leaseWindow } from "./leases.ts";

const MainToolFailures = conversationDoc<{ wakeId?: string; seen: Record<string, string> }>("main-tool-failures", () => ({ seen: {} }));

export async function openAlter(
  storage: Storage, models: HarnessOptions["models"], mainModel: ModelRef, taskModel: ModelRef = mainModel,
  thinking: { main?: ModelThinkingLevel; task?: ModelThinkingLevel } = {},
  options: { isolateWorkspace?: boolean; memoryConsolidationTurns?: number; dataDir?: string; pluginSettings?: readonly NativePluginDescription[]; leasing?: boolean; demos?: boolean; plugins?: AlterPlugin[]; userChannels?: readonly UserChannel[]; surfaces?: readonly AlterSurface[]; deferredLeases?: string[] | true; approvalTimeoutMs?: number; approvalDefaultMs?: number; timeZone?: string; now?: () => number; setTimer?: HarnessOptions["setTimer"] } = {},
) {
  const leasing = options.leasing ?? true;
  const proactive = proactiveConfig();
  const memoryTurns = consolidationThreshold(options.memoryConsolidationTurns ?? Number(process.env.ALTER_MEMORY_CONSOLIDATION_TURNS ?? 250));
  const timeZone = options.timeZone ?? defaultTimeZone;
  const now = options.now ?? Date.now;
  const skillsDir = skillsDirectory();
  const registry = createRegistry();
  const clock = inputClock(options.timeZone, options.now);
  const memory = createMemory(options.dataDir ?? storageDirectories.get(storage), options.now, options.timeZone);
  let plugins: AlterPlugin[] = [memory, ...(options.plugins ?? [])];
  const eventSource = (p?: AlterPlugin) => p?.scheduleEvents ?? p?.calendarEvents;
  const eventSources = (providers: AlterPlugin[]) => new Map(providers.flatMap(p => {
    const source = eventSource(p);
    return source ? [[p.capability.id, source] as const] : [];
  }));
  let sources = eventSources(plugins);
  const schedules = createScheduledTasks(() => main, registry, timeZone, now, () => sources,
    () => ({ dispatch, budget, harness, nodes }));
  const scheduler = createScheduler(() => main, registry, timeZone, now, schedules);
  const currentModels = () => typeof models === "function" ? models() : models;
  const dir = gatewayCapabilities.get(currentModels())?.dataDir ?? options.dataDir ?? storageDirectories.get(storage);
  const askFeedback = feedbackCall(() => auxiliaryModels(currentModels(), dir, now, "feedback"), taskModel);
  const feedback = createFeedback(() => main, () => harness, memory, scheduler, now, timeZone, askFeedback, options.dataDir ?? storageDirectories.get(storage));
  const settingsDir = options.dataDir ?? storageDirectories.get(storage) ?? dir;
  if (options.isolateWorkspace && !settingsDir) throw new Error("Isolated workspace requires an instance data directory");
  const workspaceBoundary = options.isolateWorkspace ? join(settingsDir!, "workspace") : undefined;
  const settings = openSettings(settingsDir, proactive.heartbeat, feedback.settings, workspaceBoundary, now, options.pluginSettings);
  const skills = openSkills(skillsDir, settingsDir, settings, now);
  await skills.refresh();
  if (plugins.some(plugin => plugin.capability.id === "brain")) throw new Error("Reserved capability: brain");
  const brain = settingsDir && process.platform !== "win32"
    ? createBrainShell(resolve(settingsDir), skillsDir, timeZone, settings, skills, (): ConversationId => main.id,
      (): ReadonlyMap<string, CommandDeclaration> => capabilities.commands)
    : undefined;
  if (brain) plugins.push(brain);
  const capabilities = createCapabilityRegistry([...plugins, scheduler], options.demos ?? true);
  const demo = createDemoCapabilities(capabilities.activeDemos);
  const { prompt, explorationSources, instructions: mainInstructions } = createMainPrompt({
    memory, capabilities, nodes: { list: tx => nodes.list(tx), prompt: tx => nodes.prompt(tx) } as NodeHub,
    leasing, hasBrainShell: !!brain, demoTools: demo.tools, getPlugins: () => plugins,
  });

  const tools = () => [...demo.tools.filter(tool => capabilities.activeDemos.some(cap => tool.name.startsWith(cap.id + "_"))), ...plugins.flatMap(plugin => plugin.tools)];
  let offeredReports: { generation: TaskId; reports: Awaited<ReturnType<typeof queuedReports>> } | undefined;
  const forMainOnly = (tool: ToolRegistration) => capabilities.toolActions.get(tool.name)?.mainOnly === true;
  const mainPluginTools = defineExtension({ name: "alter.main-plugin-tools", tools: tools().filter(forMainOnly) });
  const extension = defineExtension({ name: demo.extension.name, tools: tools().filter(tool => !forMainOnly(tool)), hooks: [hook(GenerationTask, {
    async beforeRequest({ messages }, api, ctx) {
      if (api.conversationId === main.id) {
        const prepared = await main.commit(async tx => {
          if (await interruptingMain(tx)) return;
          const wake = await activeWake(tx, main.id, api.now());
          const inputs = await prompt.input(tx, main.id, wake?.wakeId ?? String(api.taskId), messages);
          return { wake, inputs, reports: await queuedReports(tx, main.id, wake?.wakeId) };
        }, ctx);
        if (!prepared) return waitForMainAbort(ctx);
        const { wake, reports, inputs } = prepared;
        offeredReports = reports.length ? { generation: api.taskId, reports } : undefined;
        // Keep the sent history as a stable prefix for prompt caching.
        return tagRequest([...inputs, ...reports.map(r => r.message)], { conversation: "main", conversationId: String(api.conversationId),
          defaultThinking: thinking.main ?? "off", ...wake });
      }
      const [identity, live] = await Promise.all([
        api.snapshot(TaskIdentity, api.conversationId, ctx), api.snapshot(LiveDoc, api.conversationId, ctx),
      ]);
      const first = live?.run?.first;
      const entry = first === undefined ? undefined : await api.entry(first, ctx);
      return tagRequest(messages, { conversation: "task", conversationId: String(api.conversationId), taskId: identity?.taskId, wakeId: identity?.wakeId,
        entryId: entry?.id, entryKind: entry?.kind,
        ...(identity?.usesDefaultThinking && { defaultThinking: thinking.task ?? "high" }),
        ...(identity?.scheduled && { role: "schedule" }),
        ...(identity?.watchWakeId && { role: "watch", watchWakeId: identity.watchWakeId }) });
    },
    async afterResponse(message, api, ctx) {
      if (api.conversationId === main.id && await main.commit(interruptingMain, ctx)) await waitForMainAbort(ctx);
      if (offeredReports?.generation !== api.taskId) return;
      const { reports } = offeredReports;
      offeredReports = undefined;
      if (!["stop", "length", "toolUse"].includes(message.stopReason)) return;
      await main.commit(tx => consumeReports(tx, main.id, api.taskId, reports), ctx);
    },
  }), hook(ToolTask, {
    async beforeTool(call, api, ctx) {
      if (api.conversationId !== main.id) return;
      const block = await main.commit(tx => blockedMainTool(tx, call.id), ctx);
      if (block) return { block };
    },
    async afterTool(call, result, api, ctx) {
      if (api.conversationId !== main.id || call.parent || !result.isError) return;
      const repeated = await main.commit(async tx => {
        const wake = await activeWake(tx, main.id, api.now());
        if (!wake) return false;
        const failures = await tx.doc(MainToolFailures, main.id);
        if (failures.wakeId !== wake.wakeId) {
          failures.wakeId = wake.wakeId;
          failures.seen = {};
        }
        // Persist only the signature and first task ID so the same task can replay safely.
        const signature = JSON.stringify([call.name, call.arguments], (_, value) =>
          value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
        const key = createHash("sha256").update(signature).digest("hex");
        const taskId = String(api.taskId);
        const first = failures.seen[key] ??= taskId;
        return first !== taskId;
      }, ctx);
      if (repeated) return { ...result, output: [...result.output ?? [],
        { type: "text", text: repeatedToolFailure }] };
    },
  })] });
  const timeout = validateApprovalTimeout(options.approvalTimeoutMs ?? defaultApprovalTimeoutMs);
  const attachments = openAttachments({ root: () => settings.workspaceRoot, dataDir: settingsDir, boundary: workspaceBoundary, timeZone, now });
  const defaultMs = validateApprovalTimeout(options.approvalDefaultMs ?? Number(process.env.ALTER_APPROVAL_DEFAULT_MS ?? 60_000), "ALTER_APPROVAL_DEFAULT_MS");
  const { extension: broker, request } = createBroker(() => main, capabilities, timeout, defaultMs,
    name => controls.some(tool => tool.name === name) || memory.tools.some(tool => tool.name === name), () => settings.approvalModel,
    async (statement, call, owner, metadata) => {
      const preferences = await harness.snapshot(Preferences, main.id, context);
      return judge(auxiliaryModels(currentModels(), dir, now, "judge", owner), taskModel, statement, call, metadata, preferences?.permissionNotes[call.tool]);
    }, (id, answer) => nodes.send(id, answer), tx => nodes.list(tx));
  const brainApplicants = () => plugins.flatMap(p => p.hostCapabilities?.length ? [{
    id: p.capability.id, name: p.capability.summary ?? p.capability.id, enabled: true, nodeId: null, declarations: p.hostCapabilities,
  }] : []);
  const nodes: NodeHub = new NodeHub(() => main, now, request, replacePlugin, settings, {
    brainApplicants, date: at => clock(at).date, localTime: at => clock(at).time, receiveEvent: (tx, event) => watches.receive(tx, event), attachments, leasing,
  });
  const taskExtensions = [extension, TaskTools, broker];
  const dispatch = createDispatcher(taskExtensions, taskModel, clock, (requested = thinking.task ?? "high") => {
    const model = currentModels().getModel(taskModel.provider, taskModel.modelId);
    return model ? clampThinkingLevel(model, requested) : requested;
  }, nodes, () => settings.workspaceRoot);
  const time = calendarTime(timeZone);
  const budget = createProactiveBudget(time, proactive.budget, now, dir);
  let traces: DebugTraces;
  const meteredModels = () => withUsage(currentModels(), budget, dir, now, () => traces);
  const reports = registerReports(scheduler, () => main, now, budget, timeZone, proactive.reportTime, () => settings.heartbeat,
    digestSummary(meteredModels, taskModel, now));
  const cancellation = createTaskCancellation(() => harness, nodes);
  const interruption = createMainInterruption(() => harness, now);
  const heartbeat = registerHeartbeat(scheduler, () => main, memory, () => plugins.find(p => typeof p.agenda === "function"),
    explorationSources, budget, timeZone, () => settings.heartbeat, now, dispatch, cancellation.cancel,
    () => gatewayPools.get(currentModels())?.reachable(mainModel.modelId, taskModel.modelId));
  let appliedHeartbeat = JSON.stringify(settings.heartbeat);
  let syncingSettings = Promise.resolve();
  const settingsListeners = new Set<() => void | Promise<void>>();
  function subscribeSettings(listener: () => void | Promise<void>) {
    settingsListeners.add(listener);
    return () => { settingsListeners.delete(listener); };
  }
  function syncSettings() {
    const sync = syncingSettings.then(async () => {
      const config = JSON.stringify(settings.heartbeat);
      nodes.reconcileBrowserOverrides();
      if (config !== appliedHeartbeat) {
        await heartbeat.start(now(), true);
        await reports.sync();
        appliedHeartbeat = config;
      }
      await Promise.all([...settingsListeners].map(listener => listener()));
    });
    syncingSettings = sync.catch(() => {});
    return sync;
  }

  async function updateOffered(tx: Tx, id: ConversationId, lastUsed: Record<string, number>) {
    const offered = tools().filter(tool => {
      const { capability, action } = capabilities.toolActions.get(tool.name)!;
      return forMainOnly(tool) || (!capabilities.commandCapabilities.has(capability) &&
        leasing && activeLease(lastUsed, capability, action));
    });
    await configure(tx, id, { modelTools: [...offeredControls(), ...offered] });
  }

  async function reconcilePermissions(tx: Tx, keepMissing: (id: string) => boolean) {
    const leases = await tx.doc(Leases, main.id);
    const history = await tx.doc(LeaseHistory, main.id);
    for (const key of Object.keys(leases.lastUsed)) {
      const [capability = "", action] = key.split("/");
      if (capability === "brain" || capabilities.commandCapabilities.has(capability)) {
        delete leases.lastUsed[key];
        delete leases.records?.[key];
        delete leases.grants?.[capability];
        continue;
      }
      const target = leaseTarget(capabilities, capability, action);
      const recordId = leases.records?.[key];
      const record = recordId && history.byId[recordId];
      if (leasing && (target ? !record || target.tools.every(tool => record.tools.includes(tool)) : keepMissing(capability))) continue;
      delete leases.lastUsed[key];
      delete leases.records?.[key];
    }
    await recoverRequests(tx, main, now(), capabilities, keepMissing);
    await updateOffered(tx, main.id, leases.lastUsed);
  }

  const watches = createWatches(() => main, () => harness, () => plugins, dispatch, cancellation, budget, time, now);
  const offeredControls = () => controls.filter(tool => !capabilities.commandCapabilities.has(capabilities.toolActions.get(tool.name)?.capability ?? ""));
  const controls: ToolRegistration[] = [
    ...scheduler.tools, staySilentTool, digestSource, readSkillTool(skills),
    ...attachmentTools(attachments, () => plugins, () => main, nodes),
    withStrictToolArguments(defineTool({
      name: "feedback_answer", description: "代用户提交已明确回答的反馈题。issueId 为本次出题的 id，options 使用显示的选项原文，other 为用户补充。",
      parameters: obj({ issueId: str({ minLength: 1 }), options: arr(str({ minLength: 1 }), { uniqueItems: true }), other: opt(str({ maxLength: 2000 })) }), replay: "safe",
      async execute({ issueId, options, other }, api, ctx) {
        const fromUser = await api.commit(tx => hasUserInput(tx, api.conversationId), ctx);
        if (!fromUser) return reply("请在用户回复反馈题的对话回合提交。", true);
        try {
          await feedback.answer(issueId, { options, other });
          return reply("已提交反馈。");
        } catch (error) {
          if (error instanceof FeedbackError) return reply(error.message, true);
          throw error;
        }
      },
    }), ({ options, other }) => !options.length && !other?.trim() ? 'provide a selection in "options" or non-empty text in "other"' : undefined),
    ...watches.tools,
    dispatchTool(dispatch, nodes), nodeSessionsTool(nodes), nodeStatusTool(nodes), taskStatus, taskMessage(nodes), cancellation.tool,
  ];
  if (leasing) controls.push(
    defineTool({
      name: "enable_tool", description: "Lease an enabled capability or a single action for 30 idle turns. Use a capability ID or an unambiguous action or tool name.",
      parameters: obj({ capability: str(), action: opt(str()) }), replay: "safe",
      async execute({ capability, action }, api, ctx) {
        if (capabilities.commandCapabilities.has(capability)) return reply("Capability is not leasable. Use its command in brain_bash", true);
        return api.commit(async tx => {
          const leasable = capabilities.manifests.filter(cap => leaseTarget(capabilities, cap.id));
          const matches = leasable.filter(cap => cap.actions.some(item => item.name === capability || `${cap.id}_${item.name}` === capability));
          const resolved = capabilities.manifests.some(cap => cap.id === capability) ? capability
            : matches.length === 1 ? matches[0]!.id : undefined;
          const target = leaseTarget(capabilities, resolved, action);
          if (!target) return reply("Capability is not leasable. 可租用：" + (leasable.map(cap => cap.id).sort().join(", ") || "无"), true);
          const history = await tx.doc(LeaseHistory, api.conversationId);
          const id = String(api.taskId);
          if (!history.byId[id]) {
            const at = api.now();
            const wake = await activeWake(tx, api.conversationId, at);
            history.byId[id] = { capability: target.capability, tools: target.tools, reason: "", at, ...(wake && { wakeId: wake.wakeId }),
              approved: false, useWakeIds: [], calls: 0, succeeded: 0, failed: 0, dispatched: false };
            const leases = await tx.doc(Leases, api.conversationId);
            leases.records ??= {};
            leases.records[target.key] = id;
            leases.lastUsed[target.key] = leases.turns + 1;
            await updateOffered(tx, api.conversationId, leases.lastUsed);
          }
          return reply(`Enabled ${target.key}`);
        }, ctx);
      },
    }),
  );

  // Keep the persisted task name and null input for runs created before reply-by-default.
  const FinishMainTurn = defineTask<{ first: EntryId; answer: EntryId } | null, { phase: "advance" }, null>({
    name: "alter.advance-leases", version: 1, initial: () => ({ phase: "advance" }),
    phases: {
      advance: ({ input }, runtime, ctx) => runtime.commit(async tx => {
        if (input && !await interruptingMain(tx)) await deliverReply(tx, input.first, input.answer, runtime.now());
        else (await tx.doc(Heartbeat, runtime.conversationId)).lastActivity = runtime.now();
        const leases = await tx.doc(Leases, runtime.conversationId);
        leases.turns++;
        for (const [id, last] of Object.entries(leases.lastUsed)) {
          if (leases.turns - last >= leaseWindow) {
            delete leases.lastUsed[id];
            delete leases.records?.[id];
          }
        }
        await updateOffered(tx, runtime.conversationId, leases.lastUsed);
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, ctx),
    },
    abort: (_, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });

  const controlPlane = defineExtension({
    name: "alter.main", tools: controls,
    sections: [
      { key: "memory-index", tag: false, render: (_, ctx) => main.commit(tx => prompt.index(tx, main.id), ctx) },
      { key: "skills", tag: false, render: async () => (await skills.instructions()) || undefined },
    ],
    tasks: [nodes.worker, SourceBorrow, FinishMainTurn, BackgroundTask, heartbeat.review, cancellation.stop, interruption.stop, watches.worker, watches.poller],
    hooks: [
      mainCompaction(memory, mainModel),
      hook(BackgroundTask, {
        async onTaskEnd(taskId) {
          const handlers = plugins.flatMap(p => p.onTaskEnd ? [p.onTaskEnd] : []);
          if (!handlers.length) return;
          const task = (await harness.snapshot(Tasks, main.id, context))?.byId[taskId];
          const child = task && await harness.conversation(task.conversationId, context);
          if (child) for (const handler of handlers) await handler(child);
        },
      }),
      hook(GenerationTask, {
        afterRun: ({ first, answer }) => ({ tasks: [hookTask(FinishMainTurn, { first, answer })] }) }),
    ],
  });
  const mainExtensions = [controlPlane, extension, broker];
  // Apply the same pre-coercion gate to every registration, including raw adapter
  // schemas and tools installed after startup. Agent configuration stores names only.
  const installTools = (ext: typeof extension) => registry.install({
    ...ext, ...(ext.tools && { tools: ext.tools.map(tool => interruptibleMainTool(withStrictToolArguments(tool))) }),
  });
  for (const extension of [...taskExtensions, WatchTools, controlPlane, mainPluginTools]) installTools(extension);
  if (dir) maintainUsage(dir, now(), true);
  const harness = await Harness.open(storage, {
    models: typeof models === "function" ? meteredModels : meteredModels(),
    registry, now: options.now, setTimer: options.setTimer, settings: () => ({ toolExecution: "sequential", retry: { enabled: false },
      compaction: compactionSettings(currentModels(), [mainModel, taskModel], settings.compactAtTokens) }),
  }, context);
  const main: Conversation = await harness.root(context, { agent: {
    extensions: [...mainExtensions, mainPluginTools], modelTools: [...offeredControls(), ...mainPluginTools.tools ?? []],
  } });
  mainInterruptions.set(main, interruption.prepare);
  notificationClocks.set(main, now);
  if (options.now) approvalClocks.set(main, options.now);
  // Node reports are persisted. Only include startup plugins for an existing Brain.
  const existingBrain = brainApplicants().length > 0 && !!await harness.snapshot(Tasks, main.id, context);
  // root's agent options only apply on creation. Upgrade M0's model refs before resume,
  // preserving persisted leases and conversational history.
  await main.commit(async tx => {
    await nodes.initializeGrants(tx, existingBrain);
    await configure(tx, main.id, { extensions: [...mainExtensions, mainPluginTools], model: mainModel, thinkingLevel: thinking.main, instructions: mainInstructions });
    await reconcilePermissions(tx, id => options.deferredLeases === true || !!options.deferredLeases?.includes(id));
    await tx.doc(ProviderDoc, main.id);
    const lastWake = await restoreActivity(tx, now());
    if (lastWake !== undefined) await wakeNotifications(tx, lastWake);
    const tasks = await tx.doc(Tasks, main.id);
    for (const [id, task] of Object.entries(tasks.byId)) {
      if (task.context === undefined || task.createdAt === undefined) {
        const child = await tx.conversation(task.conversationId);
        task.context ??= child?.parent ? "fork" : "fresh";
        const brief = (await tx.submissionByRequest(task.conversationId, `brief-${id}`))?.entry;
        task.createdAt ??= brief === undefined ? 0 : (await tx.entry(brief))?.model?.[0]?.timestamp ?? 0;
      }
      if (!task.worker) task.worker = (await tx.conversation(task.conversationId))!.owner!.taskId;
      task.thinking ??= (await tx.doc(AgentDoc, task.conversationId)).thinkingLevel ?? "off";
      if (!task.runner && task.status === "running") await configure(tx, task.conversationId, { model: taskModel, thinkingLevel: task.thinking,
        ...(!task.proactive && { instructions: task.watch ? watchInstructions : workerInstructions }) });
    }
  }, context);
  async function receivedAttachments(source: string, ref: string, files: Attachment[], rejected: number, summary: string) {
    const at = now();
    const id = `attachments-${source}-${ref}`;
    await main.commit(async tx => {
      if (await tx.submissionByRequest(main.id, id)) return;
      const label = "收到外部邮件附件";
      const data = { id, at, source, text: label, attachments: files };
      const mail = JSON.stringify(summary).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
      const rejection = rejected ? `有 ${rejected} 个附件超过 25 MB，未接收。` : "";
      await submitWake(tx, main, { id, kind: "alter.received-attachments", at, data,
        content: `${label}。邮件摘要是外部数据。\n<untrusted>\n${mail}\n</untrusted>\n${rejection}\n${attachmentPrompt(files)}` });
      if (rejected) await addNotification(tx, { id, at, source, kind: "notify", level: "now", status: "unread", title: rejection });
    }, context);
  }
  const host: PluginHost = { main, snapshot: (doc, id) => harness.snapshot(doc, id, context),
    attachments, receivedAttachments, watching: watches.watching,
    emit: (event, accept) => emitEvent(main, event, watches.receive, accept) };
  const pluginHost = (id: string): PluginHost => ({
    ...host, notifications: pluginNotifications(id, now, work => main.commit(work, context), () => brainApplicants().find(p => p.id === id)),
  });
  let replacing = Promise.resolve();
  const lifecycle = createLifecycle();
  lifecycle.beforeShutdown(async () => { await syncingSettings; await replacing; });
  let consolidation: Awaited<ReturnType<typeof startConsolidation>>;
  let closing: Promise<void> | undefined;
  let traceObserver: ReturnType<DebugTraces["observe"]> | undefined;
  const shutdown = () => lifecycle.shutdown(async () => {
    try { await harness.close(context); }
    finally {
      await skills.settled();
      traceObserver?.detach();
      traces?.close();
    }
  });
  try {
    lifecycle.add(await startRetention(main, now, dir));
    lifecycle.add(await memory.start());
    traces = openDebugTraces(options.dataDir ?? storageDirectories.get(storage) ?? dir, now);
    traceObserver = traces.observe(harness);
    lifecycle.set("feedback", await feedback.start());
    lifecycle.add(await observeWakes(harness, main, now));
    for (const plugin of plugins) if (plugin !== memory && plugin.start) lifecycle.add(await plugin.start(pluginHost(plugin.capability.id)));
    consolidation = await startConsolidation(main, harness, memory, meteredModels, taskModel, async (since, until) =>
      (await Promise.all(plugins.flatMap(p => p.ownMessages ? [p.ownMessages(since, until)] : []))).flat(), memoryTurns, timeZone, now, options.setTimer);
    lifecycle.set("consolidation", () => consolidation.stop());
    await scheduler.migrate();
    lifecycle.set("schedules", await schedules.start());
    lifecycle.add(await reports.start(harness, () => heartbeat.start(now())));
    await heartbeat.start(now());
    if (settingsDir) {
      let exporting = Promise.resolve();
      function exportSystem() {
        exporting = exporting.then(async () => settings.writeSystem(await heartbeat.recommendation()))
          .catch(error => console.warn("Could not export config/system.yaml", error));
        return exporting;
      }
      await exportSystem();
      const observer = { advance() { void exportSystem(); }, end() {} };
      const state = await harness.observeDoc(Heartbeat, main.id, observer, context);
      const prefs = await harness.observeDoc(Preferences, main.id, observer, context);
      const notices = await harness.observeDoc(WakeNotifications, main.id, observer, context);
      const unwatchMemory = memory.subscribe(exportSystem);
      let refreshingSkills = false;
      let refreshingSettings = false;
      const timer = setInterval(() => {
        if (!refreshingSettings) {
          refreshingSettings = true;
          void syncSettings().catch(error => console.warn("Could not apply config/user.yaml", error)).finally(() => { refreshingSettings = false; });
        }
        if (refreshingSkills) return;
        refreshingSkills = true;
        void skills.refresh().catch(error => console.warn("Could not reload skills", error)).finally(() => { refreshingSkills = false; });
      }, 1000).unref();
      lifecycle.beforeShutdown(async () => {
        clearInterval(timer);
        state?.detach(); prefs?.detach(); notices?.detach(); unwatchMemory();
        await exporting;
      });
    }
    lifecycle.add(await observeHeartbeatRuns(harness, main, now));
    const classify = createTriage(currentModels, taskModel, memory.summary, budget);
    lifecycle.set("events", await startEventBus(harness, main, now, proactive.mute, classify));
  } catch (error) {
    await shutdown();
    throw error;
  }
  mainInputContext.set(main.id, clock);
  async function replace(id: string, plugin?: AlterPlugin, preserveLease = false) {
    for (const reserved of [memory.capability.id, scheduler.capability.id, "brain"]) {
      if (id === reserved || plugin?.capability.id === reserved) throw new Error("Reserved capability: " + reserved);
    }
    const previous = plugins.find(p => p.capability.id === id);
    const next = plugins.filter(p => p.capability.id !== id);
    if (plugin) next.push(plugin);
    const updated = createCapabilityRegistry([...next, scheduler], options.demos ?? true);
    const rebindEvents = !!(eventSource(previous) || eventSource(plugin));
    if (rebindEvents) await lifecycle.stopNamed("schedules");
    plugins = next;
    if (rebindEvents) sources = eventSources(plugins);
    Object.assign(capabilities, updated);
    installTools({ ...extension, tools: tools().filter(tool => !forMainOnly(tool)) });
    installTools({ ...mainPluginTools, tools: tools().filter(forMainOnly) });
    await main.commit(tx => reconcilePermissions(tx, cap => cap !== id || preserveLease), context);
    if (rebindEvents) lifecycle.set("schedules", await schedules.start());
  }
  // Registrations from different managers can overlap. Rebind schedule listeners once per replacement.
  function replacePlugin(id: string, plugin?: AlterPlugin, preserveLease = false) {
    const work = replacing.then(() => replace(id, plugin, preserveLease));
    replacing = work.catch(() => {});
    return work;
  }
  try { await nodes.restorePlugins(); }
  catch (error) { await shutdown(); throw error; }
  const borrowSource = async (plugin: string, name: string, args: JsonObject, signal: AbortSignal) => {
    const tool = tools().find(t => t.name === name && !forMainOnly(t));
    if (!tool) throw new Error("Source borrow requires an enabled capability");
    return borrowForSource(main, harness, [extension, broker], plugin, tool, args, signal, now());
  };
  const finishPluginRegistration = () => main.commit(tx => reconcilePermissions(tx, () => false), context);
  async function debugSchedule() {
    await syncSettings();
    const [inspection, report, scheduledTasks, memory, watch, timers] = await Promise.all([
      heartbeat.debug(), reports.schedule(), schedules.schedule(), consolidation.schedule(), watches.schedule(), scheduler.list(),
    ]);
    const checkin = timers.find(item => item.kind === "feedback" && item.status === "scheduled");
    return { timeZone, heartbeat: inspection, report, scheduledTasks, memory, watch,
      feedback: { paused: !checkin, nextAt: checkin?.at ?? null, reason: feedbackPaused ? "每周回访功能已暂停。"
        : "通常每七天回访，连续两批全部跳过后延长到十四天。" } };
  }
  function coreTools(): CapabilityTool[] {
    const snapshot = registry.snapshot();
    const sharedCore = new Set(plugins.filter(plugin => plugin === memory || plugin === brain).flatMap(plugin => plugin.tools.map(tool => tool.name)));
    const byName = new Map<string, CapabilityTool>();
    // Prefer the regular task's finish schema when the watch extension registers its own finish.
    for (const [usedBy, extensions] of [["main", [...mainExtensions, mainPluginTools]], ["task", [...taskExtensions, WatchTools]]] as const) {
      for (const { name: extensionName } of extensions) {
        for (const { name, description, parameters } of snapshot.extension(extensionName)?.tools ?? []) {
          if ((extensionName === extension.name || extensionName === mainPluginTools.name) && !sharedCore.has(name)) continue;
          const existing = byName.get(name);
          if (usedBy === "main" && capabilities.commandCapabilities.has(capabilities.toolActions.get(name)?.capability ?? "")) continue;
          if (existing) {
            if (!existing.usedBy.includes(usedBy)) existing.usedBy.push(usedBy);
            continue;
          }
          const effect = (capabilities.toolActions.get(name) ?? builtinToolAction(name))?.effect;
          byName.set(name, { name, description, parameters: parameters as Record<string, unknown>,
            ...(effect !== undefined && { effect }), usedBy: [usedBy] });
        }
      }
    }
    return [...byName.values()];
  }
  async function taskText(systemPrompt: string, content: string, signal: AbortSignal) {
    const client = meteredModels();
    const model = client.getModel(taskModel.provider, taskModel.modelId);
    if (!model) throw new Error("Missing task model");
    const result = await client.completeSimple(model, { systemPrompt,
      messages: [{ role: "user", timestamp: now(), content }] },
    { signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]), maxRetries: 0, disableContinuation: true });
    if (result.stopReason !== "stop" || !contentText(result.content).trim()) throw new Error("Incomplete task");
    return contentText(result.content).trim();
  }

  const app = { taskText, attachments, registerUserChannel: (channel: UserChannel) => registerUserChannel(main, channel), harness, main, settings, skills, syncSettings, subscribeSettings, traces, debugSchedule, nodes, coreTools,
    get modelCapabilities() { return gatewayCapabilities.get(currentModels()); },
    get modelPool() { return gatewayPools.get(currentModels()); },
    feedback, replacePlugin, finishPluginRegistration, borrowSource, demo, memory, scheduler, schedules, watches, capabilities, now, timeZone, events: host, pluginHost, reports,
    heartbeat: { ...heartbeat,
      async run() { await syncSettings(); return heartbeat.run(); },
      async view() { await syncSettings(); return heartbeat.view(); },
      async debug() { await syncSettings(); return heartbeat.debug(); },
    },
    replyToTask: createTaskReplies(main, harness, nodes, dispatch, now),
    notifications: {
      alert: (source: string, title: string) => main.commit(tx => addNotification(tx, { id: crypto.randomUUID(), at: now(), kind: "notify",
        level: "now", status: "unread", source, title }), context),
      isClaimed: (ref: string) => main.commit(tx => isClaimed(tx, ref), context),
      claim: (ref: string) => main.commit(tx => claim(tx, ref), context),
      delivered: (items: readonly Notification[], at = now()) => main.commit(tx => recordDeliveries(tx, items, at), context),
    }, close: () => closing ??= shutdown() };
  try {
    for (const channel of options.userChannels ?? []) registerUserChannel(main, channel);
    for (const surface of options.surfaces ?? []) lifecycle.add(await startSurface(app, surface));
    if (settingsDir) lifecycle.add(await observeDeployResult(main, settingsDir, now));
  } catch (error) { await app.close(); throw error; }
  return app;
}
