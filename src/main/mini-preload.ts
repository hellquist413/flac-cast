import { contextBridge, ipcRenderer } from "electron";
import type { MiniPlayerApi } from "../shared/contracts.js";

// The menu bar player only shows state and sends playback commands.
const api: MiniPlayerApi = {
  onState: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, state: Parameters<typeof listener>[0]) => listener(state);
    ipcRenderer.on("mini-player:state", handler);
    return () => ipcRenderer.removeListener("mini-player:state", handler);
  },
  command: (command) => ipcRenderer.send("mini-player:command", command),
  seek: (seconds) => ipcRenderer.send("mini-player:request-seek", seconds)
};

contextBridge.exposeInMainWorld("miniPlayer", api);
