import type { Effect } from "./index.ts";
import type { HostJson } from "./host-capabilities.ts";

/** Operations of a node plugin that only its own Brain half may call. They never become model tools. */
export type ServiceOperation = { name: string; effect: Effect;
  /** Works while the plugin's backend is off, for detection and setup. */
  management?: true };
export type NodeService = {
  /** Changes whenever the operations, backend or capabilities change. */
  revision: string;
  operations: ServiceOperation[];
  capabilities: HostJson;
};
/** Results above this size travel as chunks, which keeps every frame below the 1 MiB socket limit. */
export const resultChunkBytes = 192 * 1024;
export const resultTextMaxBytes = 10 * 1024 * 1024;
export const artifactMaxBytes = 25 * 1024 * 1024;
export const serviceTimeoutMaxMs = 30 * 60_000;
export const defaultServiceTimeoutMs = 120_000;
const capabilitiesMaxBytes = 256 * 1024;

export type ToolChunk = { type: "tool.chunk"; callId: string; data: string };
/** Reads one file from the output directory of a node plugin. `name` is relative, with forward slashes. */
export type ArtifactRead = { type: "artifact.read"; callId: string; adapterId: string; name: string };

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
export function validNodeService(value: unknown): value is NodeService {
  if (!record(value) || Object.keys(value).some(key => !["revision", "operations", "capabilities"].includes(key))) return false;
  const { revision, operations, capabilities } = value;
  return typeof revision === "string" && !!revision && revision.length <= 256 &&
    capabilities !== undefined && JSON.stringify(capabilities).length <= capabilitiesMaxBytes &&
    Array.isArray(operations) && operations.length > 0 && operations.length <= 128 && operations.every(op => record(op) &&
      Object.keys(op).every(key => ["name", "effect", "management"].includes(key)) &&
      typeof op.name === "string" && /^[a-z][a-z0-9_]{0,47}$/.test(op.name) &&
      (op.effect === "read" || op.effect === "write" || op.effect === "irreversible") &&
      (op.management === undefined || op.management === true)) &&
    new Set(operations.map(op => op.name)).size === operations.length;
}

export function validToolChunk(value: Record<string, unknown>) {
  return Object.keys(value).length === 3 && typeof value.data === "string" && value.data.length > 0 &&
    value.data.length <= Math.ceil(resultChunkBytes / 3) * 4;
}

export function validArtifactName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 && !/[\\\0:]/.test(value) &&
    value.split("/").every(part => part !== "" && !part.startsWith("."));
}
