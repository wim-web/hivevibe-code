import { useEffect, useState } from "react";
import type { Desktop, Notice, Startup } from "../bridge";
import { BrowserSettings } from "../browser/BrowserSettings";
import { buildKeybindingSearchRows } from "../keys/rows";
import { keyCommands } from "../keys/commands";
import type { KeybindingState } from "../keys/contract";
import { KeySettings } from "../keys/KeySettings";
import { ProvidersSettings } from "../providers/ProvidersSettings";
import { UsageSettings } from "../providers/UsageSettings";
import { RemoteSettings } from "../remote/RemoteSettings";
import { SettingsDialog } from "../settings/SettingsDialog";
import type { DeviceSettings, SettingsPage } from "../settings/contract";
import { appStage } from "../settings/stage";
import SettingsTasks from "../tasks/Tasks";

export type Destination = {
  page: SettingsPage;
  projectID?: string;
  anchor?: string;
  providerID?: string;
};

export function Preferences({ update, startup, desktop, device, destination, onNavigate, close, welcome, openThread, keys }: {
  update?: import("../settings/About").AppAbout["update"];
  startup: Extract<Startup, { status: "ready" }>;
  desktop: Desktop;
  device: DeviceSettings;
  destination: Destination;
  onNavigate: (dest: Destination) => void;
  close: () => void;
  welcome: () => void;
  openThread: (id: string) => void;
  keys?: KeybindingState;
}) {
  const { page, projectID, anchor, providerID } = destination;
  const { snapshot, name, version, machine } = startup;
  const { workspace } = snapshot;
  const [notices, setNotices] = useState<Notice[]>();
  const [remoteEnabled, setRemoteEnabled] = useState(false);
  useEffect(() => {
    if (page === "about" && !notices) void desktop.notices().then(setNotices);
    void desktop.remote({ type: "status" }).then(response => setRemoteEnabled(response.enabled));
  }, [page, desktop]);
  return <SettingsDialog snapshot={snapshot} page={page} projectID={projectID} providerID={providerID}
    anchor={anchor} device={device} invoke={desktop.settings} workspace={desktop.workspace}
    onPage={(next, key) => onNavigate({ page: next, projectID, anchor: key })}
    onProject={id => onNavigate({ ...destination, projectID: id })} onClose={close}
    onWelcome={welcome} machineName={machine} providerInvoke={desktop.provider} stage={appStage(version)}
    about={{ name, version, notices, update }} remoteEnabled={remoteEnabled}
    keybindingSearch={buildKeybindingSearchRows(keys)}
    slots={{
      model: <ProvidersSettings workspace={workspace} invoke={desktop.provider} providerID={providerID}
        projectID={projectID} onOpenSettings={(scope, id) => onNavigate({
          page: scope === "project" ? "project" : "model", providerID: id, projectID,
        })} />,
      keybindings: <KeySettings invoke={desktop.keys} state={keys} focusCommand={keyCommands.find(c => c === anchor)}
        sendShortcut={device.sendShortcut} />,
      usage: <UsageSettings workspace={workspace} invoke={desktop.provider}
        initialMetric={anchor === "limits" ? "limits" : "tokens"} onDismiss={close} />,
      browser: <BrowserSettings invoke={desktop.browser} />,
      "scheduled-tasks": <SettingsTasks snapshot={snapshot} invoke={desktop.tasks} preferredProject={projectID}
        openThread={openThread} taskID={anchor} />,
      "remote-access": <RemoteSettings invoke={desktop.remote}
        openExternal={async url => { await desktop.workspace({ action: "external", url }); }}
        writeClipboard={async text => { await desktop.workspace({ action: "copy", text }); }} />,
    }} />;
}
