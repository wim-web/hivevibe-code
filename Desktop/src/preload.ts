import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { Desktop, DesktopCommands, Notifications } from "./bridge";

function invoke<K extends keyof DesktopCommands>(name: K) {
  return (...args: Parameters<DesktopCommands[K]>): ReturnType<DesktopCommands[K]> =>
    ipcRenderer.invoke("tn:" + name, ...args) as ReturnType<DesktopCommands[K]>;
}

const available = new Set<keyof Notifications>(["update", "changes", "terminal", "browser", "keys", "link", "menu"]);
const bridge: Desktop = {
  linkScheme: process.argv.includes("--hvc-release") ? "hvc" : "hvc-preview",
  load: invoke("load"),
  workspace: invoke("workspace"),
  project: invoke("project"),
  chat: invoke("chat"),
  terminal: invoke("terminal"),
  git: invoke("git"),
  github: invoke("github"),
  async files(request) {
    if (request.action === "followLink" && !navigator.userActivation?.isActive) {
      throw new Error("Click a file link to open it.");
    }
    return invoke("files")(request);
  },
  provider: invoke("provider"),
  settings: invoke("settings"),
  browser: invoke("browser"),
  remote: invoke("remote"),
  tasks: invoke("tasks"),
  keys: invoke("keys"),
  link: invoke("link"),
  on(channel, callback) {
    if (!available.has(channel)) throw new Error("Unknown event.");
    const receive = (_event: Electron.IpcRendererEvent, data: Parameters<typeof callback>[0]) => callback(data);
    ipcRenderer.on("tn:" + channel, receive);
    return () => { ipcRenderer.off("tn:" + channel, receive); };
  },
  async storeAttachment(file) {
    const path = webUtils.getPathForFile(file);
    if (!path && file.size > 50 * 1024 ** 2) throw new Error("Choose the file from disk to attach files over 50 MB.");
    return ipcRenderer.invoke("tn:attach", file.name, path || new Uint8Array(await file.arrayBuffer()));
  },
  droppedPaths: files => files.map(file => webUtils.getPathForFile(file)).filter(Boolean),
  ready: () => ipcRenderer.send("tn:ready"),
  showContextMenu: request => ipcRenderer.invoke("tn:context-menu", request),
  preview: html => ipcRenderer.invoke("tn:preview", html),
  releasePreview: url => ipcRenderer.send("tn:release-preview", url),
  update: action => ipcRenderer.invoke("tn:update", action),
  finishClose: success => ipcRenderer.send("tn:finish-close", success === true),
};

if (process.isMainFrame) contextBridge.exposeInMainWorld("hvc", bridge);
