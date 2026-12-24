export type DesktopOptions = { autostart: boolean; keepAlive: boolean; onboarded?: boolean };
export type DesktopNodeStatus = {
  paired: boolean; name: string | null; server: string; roots: string[]; options: DesktopOptions;
  loaded: boolean; pid: number | null; state: string | null; version?: string; foreground?: boolean;
  failure?: { code: string; message: string };
  // Set when the hub refused this node's protocol; state then carries the message naming the side to upgrade.
  upgrade?: "node" | "server";
};
export type DesktopBrainStatus = {
  enabled: boolean; running: boolean; relay: "connected" | "connecting" | "offline"; version?: string; port?: number; error?: string;
};
export type DesktopHub = { server: string; official: boolean };
export type HarnessInfo = {
  id: "pi" | "claude-code" | "codex" | "opencode" | "dsh"; name: string; installed: boolean;
  version: string | null; path: string | null; managed: boolean; installable: boolean;
};
export type UpdateState = {
  current: string;
  status: "idle" | "checking" | "available" | "downloading" | "ready" | "installing" | "error";
  version: string | null; notes: string | null; progress: number | null; checkedAt: number | null; error: string | null;
};
export type DesktopBridge = {
  platform?: string;
  hub?(): Promise<DesktopHub>;
  setHub?(url: string): Promise<DesktopHub>;
  signOut?(): Promise<void>;
  signedIn(): Promise<boolean | void>;
  pairWithCode(code: string): Promise<boolean | void>;
  node: {
    status(): Promise<DesktopNodeStatus>;
    setOptions(options: Partial<DesktopOptions>): Promise<DesktopOptions>;
    start(): Promise<void>;
    stop(): Promise<void>;
    repair?(): Promise<void>;
    chooseFolders?(): Promise<string[]>;
    setRoots?(roots: string[]): Promise<string[]>;
  };
  brain?: {
    status(): Promise<DesktopBrainStatus>;
    enable(code: string): Promise<void>;
    disable(discardLocal?: boolean): Promise<void>;
  };
  onNavigate?(cb: (view: "chat" | "local" | "nodes") => void): () => void;
  version?: string;
  harnesses?: {
    list(): Promise<HarnessInfo[]>;
    install(id: string): Promise<void>;
    onProgress(cb: (progress: { id: string; line: string }) => void): () => void;
  };
  updates?: {
    status(): Promise<UpdateState>;
    check(): Promise<UpdateState>;
    install(): Promise<null>;
    onChange(cb: (state: UpdateState) => void): () => void;
  };
};

// Injected by the desktop app's preload script; undefined in a normal browser.
export const desktop = (globalThis as { alterDesktop?: DesktopBridge }).alterDesktop;

// Electron prefixes IPC errors with the channel; keep only the message thrown in the main process.
export const desktopError = (error: unknown) => String((error as Error)?.message ?? error).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
