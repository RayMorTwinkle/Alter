import { contextBridge, ipcRenderer } from "electron";

// The web app feature-detects window.alterDesktop to show desktop-only pages and pairing options.
contextBridge.exposeInMainWorld("alterDesktop", {
  signedIn: () => ipcRenderer.invoke("desktop:signed-in"),
  pairWithCode: (code: string) => ipcRenderer.invoke("desktop:pair-code", code),
  node: {
    status: () => ipcRenderer.invoke("desktop:node-status"),
    setOptions: (options: { autostart?: boolean; keepAlive?: boolean }) => ipcRenderer.invoke("desktop:node-options", options),
    start: () => ipcRenderer.invoke("desktop:node-start"),
    stop: () => ipcRenderer.invoke("desktop:node-stop"),
  },
});
