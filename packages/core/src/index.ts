// ---- Control plane & runtime ---------------------------------------------
export { Events, Leases, openAlter } from "./main.ts";
export { createLifecycle, type StopFn } from "./lifecycle.ts";
export { context, conversationDoc, defineTool, reply, openNodeSqliteStorage, type ConversationId, type Cursor, type ToolRegistration } from "./runtime.ts";
export { defineDocFamily } from "@earendil-works/pi-durable";
export { withAbortSignal } from "@earendil-works/chord/context";
export * as schema from "@earendil-works/pi-schema";
export { compactMain, MainCompactionError } from "./compaction.ts";
export { observeSurface, readSurfaceHistory, stopMainTurn, type AlterApp, type PermissionRequest, type SurfaceEvent, type SurfaceState } from "./observe.ts";
export { readTranscript, submitMessage, type TimelineItem, type TranscriptItem } from "./timeline.ts";
export { Ledger, TaskIdentity, Tasks, taskSource, taskStage, type TaskSource, type TaskStage, type LedgerEntry, type Permission, type PermissionItem, type TaskRecord } from "./state.ts";
export { findTask, readLedger, readTaskHistory } from "./history.ts";
export { historicalTaskHeadlines } from "./task-lifecycle.ts";
export { nativeSessionForTask, nativeSessionKey, taskSessionStatus, TaskMessageError, type NativeSessionTarget, type TaskMessageTarget } from "./task-messages.ts";
export { nativeSessionManagement, SessionManagement, setNativeSessionManaged } from "./session-management.ts";
export { taskWorkingDirectory } from "./task-workspace.ts";
export { commandExampleArguments, createPluginCommand, isCapabilityCommandCall, wantsFullCapabilityOutput, type CommandDeclaration, type CommandSubcommand, type PluginCommandOptions } from "./commands.ts";
export { toolArgumentError, withStrictToolArguments } from "./tool-validation.ts";

// ---- Policy, capabilities & approvals ------------------------------------
export { approvalStats, choices, isApprovalDecision, parseApprovalDecision, type ApprovalDecision, answerUserPermission, Audit, Requests, type PermissionState } from "./broker.ts";
export { HostError, type PluginAI } from "./host-ai.ts";
export { judge, type ApprovalCall, type ApprovalContext, type Judgment } from "./approval-model.ts";
export {
  actionEffect, createCapabilityRegistry, externalEventTitle, permitsBorrow, ToolLocations,
  type AlterPlugin, type Capability, type CapabilityRegistry, type ScheduleEvents, type Effect, type ExternalEvent, type WatchWhere, type WatchSource, type PluginHost,
} from "./capabilities.ts";

// ---- Proactive pipeline (heartbeat, triage, notifications) -----
export { classify } from "./triage.ts";
export { prefilter } from "./events.ts";
export { subscribeHeartbeat, type HeartbeatEvent, type HeartbeatRun } from "./heartbeat-runs.ts";
export { type PluginNotice, type PluginNotifications, Notifications, notificationContext, readNotification, updateNotification, expireOngoingNotifications, selectNativeNotifications, type Notification, type NotificationContext } from "./notifications.ts";
export { interacted, Preferences, type PreferenceSettings } from "./preferences.ts";
export { funnel } from "./funnel.ts";
export type { ScheduleItem } from "./scheduler.ts";
export { calendarTime } from "@alter/plugin-sdk/calendar-time";

// ---- Memory --------------------------------------------------------------
export { MemoryInputError, MemoryConflict, type MemoryChange, type MemoryEntry } from "./memory.ts";

// ---- Models, usage & network ---------------------------------------------
export { createGatewayModels, isUnsupportedImageError } from "./models.ts";
export { validModelOverrides, type ModelCapabilities, type ModelOverrides } from "./model-capabilities.ts";
export { prepareModelPool } from "./model-pool.ts";
export type { ModelPool, ModelPoolView, ModelPoolProvider, ModelPoolChains, ModelPoolRef } from "./model-pool.ts";
export { ModelPoolError, type ModelFetch } from "./model-upstream.ts";
export { demoManifests as manifests } from "./demo.ts";
export { appendUsage, historyDays, readUsage, usageSummary, usageTotals, type UsageLine } from "./usage.ts";
export { stats, type StatsRange } from "./stats.ts";
export { createPublicHttpFetch, fakeIpRanges, publicAddress } from "./net.ts";

// ---- Nodes, channels, plugins & attachments ------------------------------
export { NodeRpcError, PairingError } from "./nodes.ts";
export { validHarness } from "./node-state.ts";
export { nodePluginActionName, nodeCapability } from "./node-plugins.ts";
export { validModelInput, validSyncInput, validHostDeclarations, serviceTimeoutMaxMs, type HostDeclaration } from "@alter/node-protocol";
export type { NodeBinding } from "./node-bindings.ts";
export { nodeChatInput, nodeChatResult, nodeChatTool } from "./node-chat.ts";
export type { UserChannel } from "./user-channels.ts";
export { isPrivatePluginField, pluginFieldValue, PluginConfigError, type CapabilityTool, type CapabilityTools, type CatalogItem, type NativePluginDescription, type PluginCheck, type PluginDescription, type PluginField, type PluginStatus, type PluginView } from "./plugin-settings.ts";
export { PluginHttpError, type PluginRoute, type PluginRouteContext, type PluginSseFeed, type PluginWebExtensions } from "./plugin-web.ts";
export { attachmentName, AttachmentTooLarge, imageType, maxAttachmentBytes, type Attachment, type AttachmentStore, type FileDelivery } from "./attachments.ts";

// ---- Instance config, settings, skills & host metadata -------------------
export { dataDirectory, gatewayConfig, loadRepoEnv, proactiveConfig } from "./config.ts";
export { AllowedCapabilities, isCompactAtTokens, isApprovalMode, SettingsError, type ApprovalMode, type HeartbeatSettings } from "./settings.ts";
export { SkillError } from "./skill-files.ts";
export { recordBrainRevision, type BrainBuild } from "./brain-update.ts";
export { PublicOrigin, alterOriginFromRedirect } from "./public-origin.ts";
export { openRecords } from "./records.ts";
export { contractTools, agendaIndex, calendarWeb } from "./plugin-contract.ts";
export { brainLocation, offeredTools, type OfferedExecute } from "./offered-tools.ts";
export { openChannel } from "./channel.ts";
