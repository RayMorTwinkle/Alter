import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { HarnessInfo, HarnessProgress } from "./harnesses.ts";
import type { UpdateState } from "./updater.ts";

// The web app feature-detects window.alterDesktop to show desktop-only pages and pairing options.
contextBridge.exposeInMainWorld("alterDesktop", {
  signedIn: () => ipcRenderer.invoke("desktop:signed-in"),
  pairWithCode: (code: string) => ipcRenderer.invoke("desktop:pair-code", code),
  node: {
    status: () => ipcRenderer.invoke("desktop:node-status"),
    setOptions: (options: { autostart?: boolean; keepAlive?: boolean }) => ipcRenderer.invoke("desktop:node-options", options),
    start: () => ipcRenderer.invoke("desktop:node-start"),
    stop: () => ipcRenderer.invoke("desktop:node-stop"),
    repair: () => ipcRenderer.invoke("desktop:node-repair"),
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
