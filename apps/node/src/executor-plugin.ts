import { harnessIdPattern, type Harness, type NativeSession, type TranscriptItem } from "@alter/node-protocol";
import type { Input, RunningTask, Sink } from "./adapters/types.ts";
import type { Config } from "./config.ts";
import { probeExec, systemNodeEnv, type ProbeExec } from "./spawn.ts";

export const apiVersion = 1;

export type Detected = Harness & { executable?: string; nodeBin?: string };
type Detection = Omit<Detected, "id" | "sessions" | "model">;
export type DetectOptions = {
  platform?: NodeJS.Platform; exec?: ProbeExec;
  config?: Config;
  desktop?: (id: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, signal: AbortSignal) => Promise<string[]>;
};
export type DetectContext = Omit<DetectOptions, "platform" | "exec"> & {
  id: string; env: NodeJS.ProcessEnv; signal?: AbortSignal; platform: NodeJS.Platform; exec: ProbeExec;
  configuredPath?: string; model?: string;
  lookupEnv?: NodeJS.ProcessEnv; systemNodeName?: string;
};
export type SessionContext = {
  dir: string; executable: string; env: NodeJS.ProcessEnv; signal: AbortSignal;
  onClose(close: () => Promise<void>): void;
};
export type ListContext = SessionContext & {
  roots: string[]; cwd?: string; limit: number;
  add(row: NativeSession, prepare?: (row: NativeSession) => Promise<void>): Promise<void>;
  results(): NativeSession[];
  readonly size: number;
};
export type ReadContext = SessionContext & { roots: string[]; sessionId: string; metadataOnly: boolean };
export type ExecutorSetting = { field: "model" | "path"; refreshInventory?: boolean };

export const modelSetting = { field: "model" } as const satisfies ExecutorSetting;
export const pathSetting = { field: "path", refreshInventory: true } as const satisfies ExecutorSetting;
export const settingMap = { model: "models", path: "paths" } as const;

export function overrideValue(map: Config["models"], id: string) {
  return map && Object.hasOwn(map, id) ? map[id] : undefined;
}

/**
 * Draft v1 executor plugin contract (A6).
 * Export an ExecutorPlugin and register it in executors.ts. Use a stable, unique harness ID
 * (1–48 lowercase letters, digits or hyphens, beginning with a letter or digit), a display
 * name, your plugin version and this module's apiVersion.
 * detect reports the executable path, readiness and the installed executor version. Keep probes
 * cancellable and omit credentials from diagnostics. start returns the running task handle
 * and reports output, approvals, native session IDs and turn completion through the sink.
 * Declare model/path settings to use the node's persisted overrides and path-edit safeguards.
 * Set requiresSystemNode for executors that launch via system Node.js. Pass context.env to
 * child processes in detect, start and sessions. The node removes the Electron launcher from
 * PATH and clears ELECTRON_RUN_AS_NODE. On macOS and Linux, cliProbe checks simple >=x.y.z
 * package engines and can prepend a compatible fnm, nvm or Volta Node.js for this executor.
 * cliProbe reports missing or incompatible Node.js for CLI installs and can fall back to
 * desktop candidates that provide their own runtime.
 * To expose native history, implement both sessions.list and sessions.read. Register query
 * cleanup with onClose, use add and results to normalize and limit list rows, and return a
 * verified transcript location plus normalized items. The node handles wire frames and errors.
 */
export type ExecutorPlugin = {
  /** Higher values win ties after explicit usage history. Defaults to zero. */
  priority?: number;
  reviewable?(tool: string, args: unknown): boolean;
  apiVersion: typeof apiVersion;
  id: string;
  name: string;
  version: string;
  command?: string;
  requiresSystemNode?: boolean;
  settings: readonly ExecutorSetting[];
  detect(context: DetectContext): Promise<Detection>;
  start(task: Input, sink: Sink, context: { dir: string; config: Config; env: NodeJS.ProcessEnv }): RunningTask;
  sessions?: {
    list(context: ListContext): Promise<NativeSession[]>;
    read(context: ReadContext): Promise<{ cwd: string; inRoots: boolean; items: TranscriptItem[] }>;
  };
  preserveFailureText?: boolean;
};

export function executorEnv(plugin: ExecutorPlugin, nodeBin?: string, env = process.env, platform = process.platform) {
  return plugin.requiresSystemNode ? systemNodeEnv(env, platform, nodeBin) : env;
}

const validId = new RegExp(harnessIdPattern);

export class ExecutorRegistry {
  private readonly plugins = new Map<string, ExecutorPlugin>();

  constructor(plugins: readonly ExecutorPlugin[] = []) {
    for (const plugin of plugins) this.register(plugin);
  }

  register(plugin: ExecutorPlugin) {
    if (plugin.apiVersion !== apiVersion) throw new Error(`Unsupported executor plugin API version: ${plugin.apiVersion}`);
    if (!validId.test(plugin.id)) throw new Error(`Invalid executor plugin ID: ${plugin.id}`);
    if (this.plugins.has(plugin.id)) throw new Error(`Duplicate executor plugin: ${plugin.id}`);
    this.plugins.set(plugin.id, plugin);
  }

  get(id: string) { return this.plugins.get(id); }
  values() { return this.plugins.values(); }

  async detect(env = process.env, signal?: AbortSignal, paths: Config["paths"] = {}, options: DetectOptions = {}): Promise<Detected[]> {
    return Promise.all(Array.from(this.plugins.values(), async plugin => {
      const { id } = plugin;
      try {
        const platform = options.platform ?? process.platform;
        const childEnv = executorEnv(plugin, undefined, env, platform);
        const result = await plugin.detect({
          ...options, id, env: childEnv, signal, platform, exec: options.exec ?? probeExec,
          ...(plugin.requiresSystemNode && { lookupEnv: env, systemNodeName: plugin.name }),
          configuredPath: overrideValue(paths, id), model: overrideValue(options.config?.models, id),
        });
        return { id, ...result, ...(plugin.sessions && result.executable && (result.available || result.version) && { sessions: true }) };
      } catch {
        const reason = plugin.name + " 探测失败";
        return { id, available: false, state: "needs_setup", reason, detail: reason };
      }
    }));
  }
}
