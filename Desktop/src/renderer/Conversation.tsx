import { useCallback, useMemo, useRef, useState } from "react";
import { Lock, Square } from "lucide-react";
import type { Desktop } from "../bridge";
import { Chat } from "../chat/Chat";
import { DraftHero } from "../chat/DraftHero";
import { githubPullRequestURL } from "../chat/logic";
import { date, effectiveModel, isCodexCloud, newThreadEnvironment, selected, type Conversation as Thread, type Project, type Snapshot } from "../domain";
import type { FileLocation } from "../files/contract";
import { GitWorkspacePicker } from "../git/GitWorkspacePicker";
import { parseGithubLocation } from "../github/contract";
import { findGithubItems } from "../github/find";
import { t } from "../i18n";
import { ComposerModelPicker, ComposerPermissions, ModelPicker } from "../providers/ComposerControls";
import { CodexDestination } from "../providers/CodexDestination";
import { canChooseCodexDestination, cloudLabel } from "../providers/model";
import type { ProviderEntry } from "../providers/contract";
import { ComposerProviderLimits } from "../providers/LimitIndicators";
import type { DeviceSettings, SettingsPage } from "../settings/contract";
import { AutomationFixApproval, DelegatedChildren } from "../tasks/Tasks";
import { Dialog, DialogAction, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import type { Panel } from "./panels";

interface Props {
  bridge: Desktop;
  snapshot: Snapshot;
  project: Project;
  thread: Thread;
  device: DeviceSettings;
  show: (panel: Panel) => void;
  openThread: (id: string) => void;
  settings: (page: SettingsPage, projectID?: string, anchor?: string, providerID?: string) => void;
  report: (error: unknown) => void;
  addProject?: () => void;
  draftProjectLocked?: boolean;
  findMessageID?: string;
  compact?: boolean;
  sideChatID?: string;
  /** The thread is in a pane other than the active one. */
  background?: boolean;
  focusComposer?: boolean;
}

async function fileLocation(bridge: Desktop, threadID: string, path: string) {
  const result = await bridge.files({ action: "resolve", threadID, path });
  if (result.kind !== "location") return;
  return result.location;
}

export function Conversation({ bridge, snapshot, project, thread, device, compact, sideChatID, background, focusComposer = true,
  show, settings, openThread, report, findMessageID, addProject, draftProjectLocked }: Props) {
  const { workspace } = snapshot;
  const threadID = thread.id;
  const side = thread.sideChats?.find(s => s.id === sideChatID);
  const sessionID = sideChatID ?? threadID;
  const onReadBackgroundOutput = useCallback((taskID: string) =>
    bridge.workspace({ action: "backgroundOutput", threadID: sessionID, taskID }), [bridge, sessionID]);
  const state = snapshot.threads[sessionID] ?? { phase: "idle", messages: [] };
  const busy = state.phase === "starting" || state.phase === "running" || state.phase === "stopping";
  const model = side?.model ?? effectiveModel(workspace, project, thread);
  const [providerEntries, setProviderEntries] = useState<ProviderEntry[]>();
  const [repository, setRepository] = useState<string>();
  const parent = useRef<HTMLDivElement>(null);
  const scope = useMemo(() => ({ threadID, sideChatID }), [threadID, sideChatID]);
  const lastActivity = thread.lastActiveAt && date(thread.lastActiveAt).valueOf();
  const onOpenSettings = (scope: "provider" | "project", provider: string) =>
    scope === "project" ? settings("threads", project.id, "project-permissions", provider)
      : settings("model", undefined, undefined, provider);
  const onExternalLink = (url: string, external = false) => {
    if (/^hvc(?:-preview)?:\/\//i.test(url)) {
      void bridge.link({ action: "open", url }).catch(report);
      return;
    }
    if (!external && device.pullRequestLinksOpenInApp) {
      const pr = githubPullRequestURL(url);
      const location = parseGithubLocation(pr?.replace(/(\/pull\/\d+)\/changes(?=[/?#]|$)/i, "$1/files") ?? url);
      if (location) {
        show({ kind: "github", location });
        return;
      }
      if (pr) {
        const browserThreadID = compact && selected(workspace).thread?.id || threadID;
        void bridge.browser({ type: "newTab", threadID: browserThreadID, profile: "standard" }).then(async result => {
          if (result.type !== "state" || !result.state.selectedTabID) return;
          await bridge.browser({ type: "navigate", threadID: browserThreadID, tabID: result.state.selectedTabID, address: url });
          show({ kind: "browser" });
        }).catch(report);
        return;
      }
    }
    void bridge.workspace({ action: "external", url }).catch(report);
  };
  const [fileChoices, setFileChoices] = useState<{ sessionID: string; locations: FileLocation[]; external?: boolean }>();
  const openFailure = () => new Error(t("Could not open this file.", "このファイルを開けませんでした。"));
  const onFileLink = (_location: FileLocation, href: string, external?: boolean) => {
    void bridge.files({ action: "followLink", threadID, path: href.trim(), external }).then(result => {
      if (result.kind === "location") show({ kind: "files", location: result.location });
      else if (result.kind === "linkChoices") setFileChoices({ sessionID, locations: result.locations, external });
      else if (result.kind !== "ok") throw openFailure();
    }).catch(report);
  };
  const chooseFile = (location: FileLocation) => {
    setFileChoices(undefined);
    if (!fileChoices?.external) return show({ kind: "files", location });
    void bridge.files({ action: "open", threadID, path: location.path }).then(result => {
      if (result.kind !== "ok") throw openFailure();
    }).catch(report);
  };
  const onLoadMarkdownImage = useCallback(async (href: string) => {
    const result = await bridge.files({ action: "markdownImage", href, threadID });
    if (result.kind !== "markdownImage") return;
    const bytes = result.bytes;
    let binary = "";
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return "data:" + result.mimeType + ";base64," + btoa(binary);
  }, [bridge, threadID]);
  const onLoadVisualization = useCallback(async (href: string) => {
    const location = await fileLocation(bridge, threadID, href);
    if (!location || !/\.html?$/i.test(location.path)) return;
    const result = await bridge.files({ action: "preview", path: location.path, threadID });
    return result.kind === "text" && !result.clipped ? result.text : undefined;
  }, [bridge, threadID]);
  const onLoadWidget = useCallback(async (widgetID: string) => {
    const result = await bridge.workspace({ action: "widget", ...scope, widgetID });
    return result.type === "widget" ? result.html : undefined;
  }, [bridge, scope]);
  const onFindFiles = useCallback(async (query: string) => {
    const result = await bridge.files({ action: "search", threadID, query });
    if (result.kind !== "search") return [];
    return result.entries.flatMap(({ name, path, kind }) => kind === "link" ? [] : [{ name, path, kind }]);
  }, [bridge, threadID]);
  const onFindGithubItems = useCallback((query: string) =>
    findGithubItems(bridge.github, { threadId: threadID }, query), [bridge, threadID]);
  const onOpenAutomation = (id: string) => settings("scheduled-tasks", undefined, id);
  const tasks = { snapshot, threadID, invoke: bridge.tasks, openThread, openScheduledTask: onOpenAutomation, openExternal: onExternalLink };
  const location = thread.location;
  const cloud = isCodexCloud(thread);
  const chooseDestination = !side && !compact && !state.turnID && !state.messages.length && canChooseCodexDestination(thread, model);
  const mode = location && "newWorktree" in location ? "newWorktree" : location && "worktree" in location ? "worktree" : "local";
  const fixedCloudModel = cloud && !chooseDestination;
  const canRunCode = !cloud && !project.detached && !thread.archived && !thread.providerSubagent && !thread.importedPiSessionID &&
    !thread.worktreeLaunch && mode !== "newWorktree";
  return <>
    <Chat {...{ workspace, project, thread, state, sideChatID, compact, findMessageID, providerEntries }}
      revision={snapshot.revision} invoke={bridge.chat} sendShortcut={device.sendShortcut} followUp={device.followUpBehavior}
      threadLinkScope={snapshot.threadLinkScope} managedShortcuts background={background} focusComposer={compact ? !!sideChatID : focusComposer}
      onOpenAutomation={onOpenAutomation} onExternalLink={onExternalLink} onFileLink={cloud ? undefined : onFileLink} onThreadLink={openThread}
      onLoadMarkdownImage={cloud ? undefined : onLoadMarkdownImage} onLoadVisualization={cloud ? undefined : onLoadVisualization} onLoadWidget={onLoadWidget}
      onFindFiles={cloud ? undefined : onFindFiles} onFindGithubItems={onFindGithubItems}
      onCopy={async text => { await bridge.workspace({ action: "copy", text }); }}
      onRunCode={canRunCode ? async command => {
        if (compact && !sideChatID) await bridge.workspace({ action: "select", threadID });
        await bridge.terminal({ kind: "run", threadID, command });
      } : undefined}
      onWorktreeAction={async choice => { await bridge.workspace({ action: "worktree", threadID, choice }); }}
      onPreviewFile={(messageID, attachmentID, name) => show({ kind: "attachment", ...scope, messageID, attachmentID, name })}
      onLoadAttachment={async (messageID, attachmentID) => {
        const result = await bridge.workspace({ action: "attachment", ...scope, messageID, attachmentID });
        if (result.type === "attachment") return result.payload;
      }}
      storeAttachment={bridge.storeAttachment}
      onSaveDraftFile={async attachmentID => {
        await bridge.workspace({ action: "saveDraftFile", ...scope, attachmentID });
      }}
      onSaveAttachment={async (messageID, attachmentID) => {
        await bridge.workspace({ action: "attachment", ...scope, messageID, attachmentID, save: true });
      }}
      onReadBackgroundOutput={onReadBackgroundOutput}
      onStopBackgroundWork={async () => { await bridge.workspace({ action: "stopBackground", threadID: sessionID }); }}
      onSideChat={compact || cloud ? undefined : async (text, attachments) => {
        const result = await bridge.workspace({ action: "newSide", threadID, text, attachments });
        if (result.type === "done" && result.sideChatID) show({ kind: "side", id: result.sideChatID });
      }}
      canSideChat={!compact && !cloud && !thread.isDraft}
      forkPlace={!cloud && repository === threadID ? newThreadEnvironment(workspace, project) : undefined}
      readOnlyFooter={thread.providerSubagent ? <div className="hvc-chat-read-only">
        {thread.providerSubagent.result ?? thread.providerSubagent.progress ?? t("Subagent", "サブエージェント")}
        {state.stoppable && <button onClick={() => void bridge.workspace({ action: "stopChild", threadID }).catch(report)}>
          <Square size={12} />{t("Stop", "停止")}</button>}
      </div> : undefined}
      delegatedChildren={parentMessageID => <DelegatedChildren {...tasks} parentMessageID={parentMessageID} all={false} />}
      draftHeading={<DraftHero project={project} workspace={workspace}
        actions={addProject && !draftProjectLocked && thread.isDraft && !thread.composerSubmission && !thread.historyModel &&
          !(thread.location && "worktree" in thread.location) ? {
          add: addProject,
          change: projectID => {
            // The moved draft stays in the active pane, but its composer may be a new one.
            const pane = ".hvc-pane[data-active] ";
            void bridge.workspace({ action: "new", projectID, fromDraft: { projectID: project.id, threadID } })
              .then(() => requestAnimationFrame(() => document.querySelector<HTMLElement>(
                projectID ? pane + ".hvc-chat-prompt" : pane + "[data-draft-project-trigger]")?.focus()))
              .catch(report);
          },
          pin: target => {
            void bridge.workspace({ action: "project", operation: target.pinned ? "unpin" : "pin", projectID: target.id }).catch(report);
          },
        } : undefined} />}
      onModelPicker={side || fixedCloudModel ? undefined : () => parent.current?.querySelector<HTMLButtonElement>(".provider-model-chip")?.click()}
      modelPicker={fixedCloudModel ? <span className="truncate text-xs text-muted-foreground">{model.model}</span> : <div className="hvc-composer-models" ref={parent}>
        {side ? <ModelPicker workspace={workspace} model={model} invoke={bridge.provider} onProviders={setProviderEntries}
          target={{ scope: "side", threadID, sideChatID: side.id }} disabled={busy} onOpenSettings={onOpenSettings} />
          : <ComposerModelPicker workspace={workspace} threadID={threadID} invoke={bridge.provider}
            onProviders={setProviderEntries} onOpenSettings={onOpenSettings} />}
      </div>}
      permissionPicker={!side && !cloud && <ComposerPermissions workspace={workspace} threadID={threadID} invoke={bridge.provider} onOpenSettings={onOpenSettings} />}
      workspacePicker={!side && (chooseDestination || cloud || !project.kind) && <>
        {chooseDestination && <CodexDestination key={threadID + model.provider} thread={thread} provider={model.provider}
          busy={busy} invoke={bridge.provider} report={report} />}
        {fixedCloudModel && <div className="flex min-w-0 items-center gap-1.5 px-2 pt-2 text-xs text-muted-foreground">
          <Lock className="size-3.5 shrink-0" /><span className="truncate" title={cloudLabel(thread)}>{cloudLabel(thread)}</span>
        </div>}
        {!cloud && !project.kind && <GitWorkspacePicker threadID={threadID} invoke={bridge.git}
          workspaceMode={mode} cow={location && "newWorktree" in location && location.newWorktree.cow} startFromRemote={thread.worktreeStartsFromRemote} busy={busy} shortcuts={false}
          commandsOnly={!thread.isDraft || !!thread.worktreeLaunch || !!state.messages.length || !!compact}
          revision={state.lastFinishedTurnID} onRepository={setRepository} />}
      </>}
      onUnsettle={!side && thread.shelf === "settled" ? async () => {
        await bridge.workspace({ action: "row", threadID, operation: "unsettle" });
      } : undefined}
      limits={!side && <ComposerProviderLimits invoke={bridge.provider} preferences={workspace.providers} provider={model.provider} lastActivity={lastActivity}
        onOpenUsage={() => settings("usage", undefined, "limits")} />}
    />
    {!side && thread.automationRun && <AutomationFixApproval {...tasks} />}
    {fileChoices?.sessionID === sessionID && <Dialog open onOpenChange={open => { if (!open) setFileChoices(undefined); }}>
      <DialogPopup>
        <DialogHeader><DialogTitle>{t("Choose a file to open", "開くファイルを選択")}</DialogTitle></DialogHeader>
        <DialogPanel className="space-y-1">
          {fileChoices.locations.map(location => <DialogAction key={location.path} variant="ghost" size="sm-multiline"
            className="w-full justify-start py-2 text-left font-mono text-xs wrap-anywhere"
            onClick={() => chooseFile(location)}>{location.path}</DialogAction>)}
        </DialogPanel>
      </DialogPopup>
    </Dialog>}
  </>;
}
