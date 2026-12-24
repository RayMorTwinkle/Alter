import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { BrainStatus } from "@alter/node/brain";
import type { HarnessInfo, HarnessProgress } from "./harnesses.ts";
import type { Options } from "./helper.ts";
import type { NotificationStatus } from "./phone.ts";
import type { UpdateState } from "./updater.ts";
import type { DesktopHub } from "./hub.ts";

type View = "chat" | "local" | "nodes";
const versionArg = "--alter-desktop-version=";
const navigateListeners = new Set<(view: View) => void>();
let pendingView: View | undefined;
ipcRenderer.on("desktop:navigate", (_event, view: View) => {
  if (!navigateListeners.size) pendingView = view;
  else for (const listener of navigateListeners) listener(view);
});

// The web app feature-detects window.alterDesktop to show desktop-only pages and pairing options.
contextBridge.exposeInMainWorld("alterDesktop", {
  platform: process.platform,
  version: process.argv.find(arg => arg.startsWith(versionArg))?.slice(versionArg.length) ?? "",
  onNavigate: (cb: (view: View) => void) => {
    navigateListeners.add(cb);
    if (pendingView) queueMicrotask(() => {
      if (!pendingView || !navigateListeners.size) return;
      const view = pendingView;
      pendingView = undefined;
      for (const listener of navigateListeners) listener(view);
    });
    return () => { navigateListeners.delete(cb); };
  },
  signedIn: () => ipcRenderer.invoke("desktop:signed-in"),
  hub: (): Promise<DesktopHub> => ipcRenderer.invoke("desktop:hub"),
  setHub: (url: string): Promise<DesktopHub> => ipcRenderer.invoke("desktop:set-hub", url),
  signOut: (): Promise<void> => ipcRenderer.invoke("desktop:sign-out"),
  pairWithCode: (code: string) => ipcRenderer.invoke("desktop:pair-code", code),
  node: {
    status: () => ipcRenderer.invoke("desktop:node-status"),
    setOptions: (options: Partial<Options>) => ipcRenderer.invoke("desktop:node-options", options),
    chooseFolders: (): Promise<string[]> => ipcRenderer.invoke("desktop:node-choose-folders"),
    setRoots: (roots: string[]): Promise<string[]> => ipcRenderer.invoke("desktop:node-set-roots", roots),
    start: () => ipcRenderer.invoke("desktop:node-start"),
    stop: () => ipcRenderer.invoke("desktop:node-stop"),
    repair: () => ipcRenderer.invoke("desktop:node-repair"),
  },
  brain: {
    status: (): Promise<BrainStatus> => ipcRenderer.invoke("desktop:brain-status"),
    enable: (code: string): Promise<void> => ipcRenderer.invoke("desktop:brain-enable", code),
    disable: (discardLocal?: boolean): Promise<void> => ipcRenderer.invoke("desktop:brain-disable", discardLocal),
  },
  callPopup: {
    hold: (active: boolean) => { void ipcRenderer.invoke("desktop:call-hold", active); },
    close: () => { void ipcRenderer.invoke("desktop:call-close"); },
    focusMain: () => { void ipcRenderer.invoke("desktop:call-focus-main"); },
  },
  notifications: {
    status: (): Promise<NotificationStatus> => ipcRenderer.invoke("desktop:notification-status"),
    onChange: (cb: (status: NotificationStatus) => void) => {
      const listener = (_event: IpcRendererEvent, status: NotificationStatus) => cb(status);
      ipcRenderer.on("desktop:notification-state", listener);
      return () => { ipcRenderer.removeListener("desktop:notification-state", listener); };
    },
  },
  updates: {
    status: (): Promise<UpdateState> => ipcRenderer.invoke("desktop:update-status"),
    check: (): Promise<UpdateState> => ipcRenderer.invoke("desktop:update-check"),
    install: async (): Promise<null> => {
      const error: string | null = await ipcRenderer.invoke("desktop:update-install");
      if (error !== null) throw new Error(error);
      return null;
    },
    onChange: (cb: (state: UpdateState) => void) => {
      const listener = (_event: IpcRendererEvent, state: UpdateState) => cb(state);
      ipcRenderer.on("desktop:update-state", listener);
      return () => { ipcRenderer.removeListener("desktop:update-state", listener); };
    },
  },
  harnesses: {
    list: (): Promise<HarnessInfo[]> => ipcRenderer.invoke("desktop:harness-list"),
    install: async (id: string): Promise<void> => {
      // Recreate the error here so Electron's invoke wrapper does not change the message.
      const error: string | null = await ipcRenderer.invoke("desktop:harness-install", id);
      if (error !== null) throw new Error(error);
    },
    onProgress: (cb: (p: HarnessProgress) => void) => {
      const listener = (_event: IpcRendererEvent, progress: HarnessProgress) => cb(progress);
      ipcRenderer.on("desktop:harness-progress", listener);
      return () => { ipcRenderer.removeListener("desktop:harness-progress", listener); };
    },
  },
});
