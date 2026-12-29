import { WebContentsView } from "electron";
import { join } from "node:path";
import type { FromPeer } from "../../../Remote/src/shared/rtc";
import type { PeerFactory } from "./RemoteAccess";

// A dedicated Chromium context provides WebRTC even when no settings pane is
// mounted. Its preload has no page bridge or long-lived credentials.
export const createPeerRenderer: PeerFactory = (receive, failed) => {
  const view = new WebContentsView({ webPreferences: {
    preload: join(__dirname, "rtc-preload.cjs"), sandbox: true, contextIsolation: true,
    nodeIntegration: false, backgroundThrottling: false, partition: "hvc-rtc",
  } });
  const contents = view.webContents;
  let closed = false;
  const fail = () => { if (!closed) failed(); };
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", event => event.preventDefault());
  contents.once("render-process-gone", fail);
  const ready = new Promise<void>(resolve => {
    contents.ipc.once("rtc-ready", () => resolve());
    const timer = setTimeout(fail, 15_000);
    contents.once("destroyed", () => clearTimeout(timer));
    contents.ipc.once("rtc-ready", () => clearTimeout(timer));
  });
  contents.ipc.on("rtc", (event, id: string, packet: FromPeer) => {
    if (!closed && event.senderFrame === contents.mainFrame) receive(id, packet);
  });
  void contents.loadURL("data:text/html,<!doctype html><title>WebRTC</title>").catch(fail);
  return {
    send(id, packet) {
      void ready.then(() => { if (!closed) contents.send("rtc", id, packet); });
    },
    close() {
      closed = true;
      if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
    },
  };
};
